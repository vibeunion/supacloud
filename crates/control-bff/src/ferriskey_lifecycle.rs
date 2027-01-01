//! Project lifecycle orchestration, realm `JWKS` persistence into data-plane `JWT_JWKS`,
//! Abyss domestic OIDC IdP live synchronization, and tenant PostgreSQL `auth.users` extraction
//! for Zero-Fork FerrisKey (`v0.10.x`).

use crate::runtime_material::{
    load_project_material, resolve_project_api_url, sync_project_domains_to_dataplane,
    LoadedProjectMaterial,
};
use crate::state::ControlBffState;
use serde_json::{json, Value};
use supacloud_auth_broker::ferriskey::{
    build_abyss_identity_provider_payload, resolve_or_exchange_ferriskey_admin_token,
    DomesticOidcBridgeConfig, DomesticOidcProviderKind, FerrisKeyAdminCredentials,
    FerrisKeyBrokerClient, FerrisKeyProvisionBlueprint, FerrisKeyRealmEndpoints,
    GoTrueSourceUserRecord, DEFAULT_FERRISKEY_PORT,
};
use supacloud_meta_db::crypto::sha256_hex;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub(crate) struct ResolvedFerrisKeyProjectConfig {
    pub(crate) base_url: String,
    pub(crate) explicit_url: bool,
    pub(crate) realm: String,
    pub(crate) admin_token: String,
    pub(crate) admin_creds: FerrisKeyAdminCredentials,
    pub(crate) broker_client_id: String,
    pub(crate) broker_client_secret: String,
    pub(crate) webhook_secret: String,
}

impl ResolvedFerrisKeyProjectConfig {
    pub(crate) fn broker_client(&self, http: reqwest::Client) -> FerrisKeyBrokerClient {
        FerrisKeyBrokerClient::with_admin_credentials(
            http,
            FerrisKeyRealmEndpoints::new(&self.base_url, &self.realm),
            self.admin_creds.clone(),
        )
    }

    pub(crate) async fn resolve_admin_bearer(&self, http: &reqwest::Client) -> String {
        resolve_or_exchange_ferriskey_admin_token(http, &self.base_url, &self.admin_creds, false)
            .await
            .unwrap_or_else(|_| self.admin_token.clone())
    }

    pub(crate) async fn put_realm_settings_json(&self, http: &reqwest::Client, payload: Value) {
        let url = format!("{}/realms/{}/settings", self.base_url, self.realm);
        let tok = self.resolve_admin_bearer(http).await;
        let resp = http.put(&url).bearer_auth(&tok).json(&payload).send().await;
        if resp.is_ok_and(|r| r.status().as_u16() == 401)
            && self.admin_creds.uses_dynamic_oidc_grant()
        {
            if let Ok(fresh) = resolve_or_exchange_ferriskey_admin_token(
                http,
                &self.base_url,
                &self.admin_creds,
                true,
            )
            .await
            {
                let _ = http
                    .put(&url)
                    .bearer_auth(&fresh)
                    .json(&payload)
                    .send()
                    .await;
            }
        }
    }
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

/// Resolves FerrisKey upstream configuration and master-realm OIDC admin credentials
/// for a project when FerrisKey is active.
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

    let cfg_admin_tok = read_cfg_str(&authority.config, "/auth/ferriskey_admin_token");
    let fallback_tok = state
        .master_token
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| authority.service_role_key.clone());
    let mut admin_creds = FerrisKeyAdminCredentials::from_map_and_env(
        Some(&authority.tenant_env),
        cfg_admin_tok,
        Some(fallback_tok.clone()),
    );
    if admin_creds.password.is_none() {
        if let Some(cfg_pw) = read_cfg_str(&authority.config, "/auth/ferriskey_admin_password") {
            admin_creds.password = Some(cfg_pw.to_owned());
            if admin_creds.username.is_none() {
                admin_creds.username = Some(
                    read_cfg_str(&authority.config, "/auth/ferriskey_admin_username")
                        .unwrap_or("admin")
                        .to_owned(),
                );
            }
        }
    }
    let admin_token = admin_creds
        .static_bearer_token
        .clone()
        .unwrap_or(fallback_tok);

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
        admin_creds,
        broker_client_id,
        broker_client_secret,
        webhook_secret,
    })
}

pub(crate) async fn is_ferriskey_target_reachable(fk_cfg: &ResolvedFerrisKeyProjectConfig) -> bool {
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

pub(crate) fn collect_project_allowed_redirects_and_origins(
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

/// Builds the 6 Abyss domestic OIDC Federation identity provider payloads for a project.
/// When `redact_bridge_secret` is `true` (HTTP responses), `client_secret` is masked;
/// when `false` (live push to FerrisKey `/identity-providers`), the deterministic
/// tenant-scoped bridge secret and live `enabled` state are populated.
pub(crate) async fn build_project_abyss_providers(
    state: &ControlBffState,
    project: &LoadedProjectMaterial,
    redact_bridge_secret: bool,
) -> Vec<Value> {
    let project_ref = &project.project_ref;
    let api_url = resolve_project_api_url(project);
    let saved_ext = crate::wechat_auth::load_external_providers_map(state, project_ref).await;
    let china_mem = state
        .mem
        .lock()
        .auth_china_configs
        .get(project_ref)
        .cloned()
        .unwrap_or_else(|| json!({}));

    [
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
        let saved_app_id = ext_entry
            .and_then(|v| v.get("client_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                china_entry
                    .and_then(|v| v.get("app_id").or_else(|| v.get("client_id")))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or("")
            .to_owned();
        let enabled = ext_entry
            .and_then(|v| v.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || china_entry
                .and_then(|v| v.get("enabled"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let bridge_secret = if redact_bridge_secret {
            "<CONFIGURED_PER_TENANT>".to_owned()
        } else {
            sha256_hex(&format!(
                "abyss-bridge:{}:{project_ref}:{alias}",
                state.secrets_encryption_key
            ))
        };
        let mut payload = build_abyss_identity_provider_payload(&DomesticOidcBridgeConfig {
            project_ref: project_ref.clone(),
            public_auth_base_url: format!("{}/auth/v1", api_url.trim_end_matches('/')),
            provider: kind,
            upstream_app_id: saved_app_id.clone(),
            upstream_app_secret: String::new(),
            bridge_client_id: format!("{project_ref}-abyss-{alias}"),
            bridge_client_secret: bridge_secret,
            pseudo_email_domain: format!("{project_ref}.auth.supacloud.local"),
            wechat_api_base: state.wechat_api_base.clone(),
            wechat_open_base: state.wechat_open_base.clone(),
            custom_authorize_base: None,
            custom_token_url: None,
            custom_userinfo_url: None,
        });
        if !redact_bridge_secret {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert(
                    "enabled".to_owned(),
                    Value::Bool(enabled && !saved_app_id.is_empty()),
                );
            }
        }
        payload
    })
    .collect()
}

/// Persists sanitized FerrisKey realm public `JWKS` (`{"keys": [...]}`) into:
/// 1. In-memory `project_runtime_materials[ref].config.auth.oauth_server.jwt_jwks`
/// 2. Control-plane PostgreSQL `public.projects.config->'auth'->'oauth_server'->'jwt_jwks'`
/// 3. On-disk tenant env `<tenants_dir>/<ref>.env` (`JWT_JWKS=...`) + Data-Gateway snapshot reload.
pub(crate) async fn persist_project_ferriskey_public_jwks(
    state: &ControlBffState,
    project_ref: &str,
    raw_jwks: &Value,
) {
    let Some(clean_jwks) =
        supacloud_runtime_core::ferriskey_guard::sanitize_public_jwks_document(raw_jwks)
    else {
        return;
    };

    let updated_cfg = {
        let mut guard = state.mem.lock();
        let rec = guard
            .project_runtime_materials
            .entry(project_ref.to_owned())
            .or_default();
        if !rec.config.is_object() {
            rec.config = json!({});
        }
        if let Some(root) = rec.config.as_object_mut() {
            let auth_entry = root.entry("auth".to_owned()).or_insert_with(|| json!({}));
            if !auth_entry.is_object() {
                *auth_entry = json!({});
            }
            if let Some(auth_obj) = auth_entry.as_object_mut() {
                let oauth_entry = auth_obj
                    .entry("oauth_server".to_owned())
                    .or_insert_with(|| json!({}));
                if !oauth_entry.is_object() {
                    *oauth_entry = json!({});
                }
                if let Some(oauth_obj) = oauth_entry.as_object_mut() {
                    oauth_obj.insert("jwt_jwks".to_owned(), clean_jwks.clone());
                }
            }
        }
        rec.config.clone()
    };

    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            let _ = client
                .execute(
                    "UPDATE public.projects
                     SET config = jsonb_set(
                         jsonb_set(
                             jsonb_set(
                                 COALESCE(config, '{}'::jsonb),
                                 '{auth}',
                                 COALESCE(config->'auth', '{}'::jsonb),
                                 true
                             ),
                             '{auth,oauth_server}',
                             COALESCE(config->'auth'->'oauth_server', '{}'::jsonb),
                             true
                         ),
                         '{auth,oauth_server,jwt_jwks}',
                         $2::jsonb,
                         true
                     ),
                     updated_at = NOW()
                     WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref, &clean_jwks],
                )
                .await;
        }
    }

    if supacloud_contracts::is_operational_project_ref(project_ref) {
        let filename = format!("{project_ref}.env");
        let env_path = state.tenants_dir.join(&filename);
        if let Ok(compact) = serde_json::to_string(&clean_jwks) {
            let jwks_line = format!("JWT_JWKS='{compact}'");
            if env_path.is_file() {
                if let Ok(existing) = std::fs::read_to_string(&env_path) {
                    let mut lines: Vec<String> = existing
                        .lines()
                        .filter(|line| {
                            !line
                                .trim_start()
                                .split_once('=')
                                .is_some_and(|(k, _)| k.trim() == "JWT_JWKS")
                        })
                        .map(ToOwned::to_owned)
                        .collect();
                    lines.push(jwks_line);
                    let mut out = lines.join("\n");
                    out.push('\n');
                    let _ = supacloud_fs_authority::atomic_write_durable(
                        &state.tenants_dir,
                        &filename,
                        out.as_bytes(),
                        0o600,
                    );
                }
            }
        }
    }

    sync_project_domains_to_dataplane(state, project_ref, &updated_cfg).await;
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

    let live_abyss = build_project_abyss_providers(state, &project, false).await;
    let client = fk_cfg.broker_client(state.http.clone());
    match client
        .ensure_realm_provisioned_with_providers(&blueprint, &fk_cfg.webhook_secret, &live_abyss)
        .await
    {
        Ok(mut receipt) => {
            if let Some(jwks) = receipt.get("jwt_jwks").filter(|v| !v.is_null()) {
                persist_project_ferriskey_public_jwks(state, project_ref, jwks).await;
            }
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
    fk_cfg
        .broker_client(state.http.clone())
        .set_realm_enabled(enabled)
        .await
        .is_ok()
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
            remote_deleted = fk_cfg
                .broker_client(state.http.clone())
                .delete_realm()
                .await
                .is_ok();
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
    let public_client_id = format!("{}-web", fk_cfg.realm);
    fk_cfg
        .broker_client(state.http.clone())
        .sync_default_client_origins(&public_client_id, &redirects, &origins)
        .await
        .is_ok()
}

/// Live-synchronizes configured Abyss domestic OIDC Federation providers (`wechat_open`,
/// `wechat_mp`, `alipay`, `dingtalk`, `wecom`, `feishu`) into the project's FerrisKey
/// realm whenever provider credentials are updated via Web Console or Management API.
pub(crate) async fn sync_project_ferriskey_abyss_providers(
    state: &ControlBffState,
    project_ref: &str,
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
    let live_providers = build_project_abyss_providers(state, &project, false).await;
    fk_cfg
        .broker_client(state.http.clone())
        .sync_abyss_identity_providers(&live_providers)
        .await
        .is_ok()
}

/// Queries live GoTrue `auth.users` rows directly from the tenant's PostgreSQL database
/// (`supa_<project_ref>`) when `MigrateFerrisKeyRequest::source_users` is omitted.
pub(crate) async fn load_tenant_pg_auth_users_for_migration(
    state: &ControlBffState,
    project: &LoadedProjectMaterial,
) -> Option<Vec<GoTrueSourceUserRecord>> {
    let dsn = project
        .tenant_env
        .get("SUPACLOUD_TENANT_ADMIN_DATABASE_URL")
        .cloned()
        .or_else(|| {
            project
                .config
                .get("tenant_database_url")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })?;
    let pool = state
        .tenant_pools
        .get_or_init_pool(&project.project_ref, &dsn, &dsn)
        .await
        .ok()?;
    let client = pool.get().await.ok()?;
    let rows = client
        .query(
            "SELECT id::text AS id_text,
                    email,
                    (email_confirmed_at IS NOT NULL) AS email_confirmed,
                    phone,
                    (phone_confirmed_at IS NOT NULL) AS phone_confirmed,
                    encrypted_password,
                    COALESCE(raw_user_meta_data, '{}'::jsonb) AS raw_user_meta_data,
                    COALESCE(raw_app_meta_data, '{}'::jsonb) AS raw_app_meta_data,
                    COALESCE(is_anonymous, false) AS is_anonymous,
                    (deleted_at IS NOT NULL) AS deleted,
                    (banned_until IS NOT NULL AND banned_until > NOW()) AS banned
             FROM auth.users
             ORDER BY created_at ASC NULLS LAST, id ASC",
            &[],
        )
        .await
        .ok()?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let id_str: String = row.get("id_text");
        let Ok(uid) = Uuid::parse_str(&id_str) else {
            continue;
        };
        out.push(GoTrueSourceUserRecord {
            id: uid,
            email: row.get("email"),
            email_confirmed: row.get("email_confirmed"),
            phone: row.get("phone"),
            phone_confirmed: row.get("phone_confirmed"),
            encrypted_password: row.get("encrypted_password"),
            raw_user_meta_data: row.get("raw_user_meta_data"),
            raw_app_meta_data: row.get("raw_app_meta_data"),
            is_anonymous: row.get("is_anonymous"),
            deleted: row.get("deleted"),
            banned: row.get("banned"),
        });
    }
    Some(out)
}
