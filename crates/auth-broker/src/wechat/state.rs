use super::*;
use crate::tencent_sms::sha256_hex;
use serde_json::Map;
use std::collections::BTreeSet;
use supacloud_meta_db::crypto::{
    decrypt_secret_with_context_if_needed, encrypt_secret_if_needed,
    encrypt_secret_with_context_if_needed, EnvelopeContext,
};

pub fn is_wechat_provider_key(provider: &str) -> bool {
    matches!(
        provider.trim().to_ascii_lowercase().as_str(),
        "wechat" | "wechat_open" | "wechat_miniprogram" | "wechat_mini" | "wechat_mp"
    )
}

fn effective_secrets_key<S: WechatAuthBrokerState>(state: &S) -> String {
    let key = state.secrets_encryption_key().trim();
    if key.len() >= 32 {
        key.to_owned()
    } else {
        sha256_hex(key)
    }
}

fn secret_ctx(project_ref: &str, name: &str) -> EnvelopeContext {
    EnvelopeContext {
        project_ref: Some(project_ref.to_owned()),
        scope: Some(WECHAT_AUTH_SCOPE.to_owned()),
        name: Some(name.to_owned()),
        purpose: None,
    }
}

pub(super) async fn read_wechat_secret_plain<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    name: &str,
) -> Option<String> {
    let key = effective_secrets_key(state);
    let legacy_key = supacloud_meta_db::crypto::previous_secrets_encryption_key_from_env();
    let ctx = secret_ctx(project_ref, name);
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT value_encrypted FROM public.project_control_secrets
                     WHERE project_ref = $1 AND scope = $2 AND name = $3",
                    &[&project_ref, &WECHAT_AUTH_SCOPE, &name],
                )
                .await
            {
                let encrypted: String = row.get(0);
                if let Ok(plain) = decrypt_secret_with_context_if_needed(
                    &encrypted,
                    &key,
                    legacy_key.as_deref(),
                    Some(&ctx),
                ) {
                    let trimmed = plain.trim().to_owned();
                    if !trimmed.is_empty() {
                        return Some(trimmed);
                    }
                }
            }
        }
    }
    state
        .read_control_secret_ciphertext_memory(project_ref, WECHAT_AUTH_SCOPE, name)
        .and_then(|enc| {
            decrypt_secret_with_context_if_needed(&enc, &key, legacy_key.as_deref(), Some(&ctx))
                .ok()
        })
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

pub(super) async fn write_wechat_secret<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    name: &str,
    plain: &str,
) -> Result<(), String> {
    let key = effective_secrets_key(state);
    let ctx = secret_ctx(project_ref, name);
    let encrypted = encrypt_secret_with_context_if_needed(plain.trim(), &key, Some(&ctx))
        .map_err(|e| e.to_string())?;
    state.write_control_secret_ciphertext_memory(
        project_ref,
        WECHAT_AUTH_SCOPE,
        name,
        encrypted.clone(),
    );
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            client
                .execute(
                    "INSERT INTO public.project_control_secrets
                        (project_ref, scope, name, value_encrypted, updated_at)
                     VALUES ($1, $2, $3, $4, NOW())
                     ON CONFLICT (project_ref, scope, name)
                     DO UPDATE SET value_encrypted = EXCLUDED.value_encrypted, updated_at = NOW()",
                    &[&project_ref, &WECHAT_AUTH_SCOPE, &name, &encrypted],
                )
                .await
                .map_err(|e| format!("failed to persist WeChat control secret: {e}"))?;
        }
    }
    Ok(())
}

pub(super) async fn delete_wechat_secret<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    name: &str,
) {
    state.delete_control_secret_ciphertext_memory(project_ref, WECHAT_AUTH_SCOPE, name);
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            let _ = client
                .execute(
                    "DELETE FROM public.project_control_secrets
                     WHERE project_ref = $1 AND scope = $2 AND name = $3",
                    &[&project_ref, &WECHAT_AUTH_SCOPE, &name],
                )
                .await;
        }
    }
}

async fn sync_compat_edge_project_secret<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    env_name: &str,
    plain_value: &str,
) -> Result<(), String> {
    if plain_value.trim().is_empty() {
        return Ok(());
    }
    let key = effective_secrets_key(state);
    let encrypted =
        encrypt_secret_if_needed(plain_value.trim(), &key).map_err(|e| e.to_string())?;
    state.upsert_project_secret_ciphertext_memory(project_ref, env_name, encrypted.clone());
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            let _ = client
                .execute(
                    "INSERT INTO public.project_secrets (project_ref, name, value, updated_at)
                     VALUES ($1, $2, $3, NOW())
                     ON CONFLICT (project_ref, name)
                     DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
                    &[&project_ref, &env_name, &encrypted],
                )
                .await;
        }
    }
    Ok(())
}

fn sanitize_domain(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('@').to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed.contains('.')
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
    {
        return None;
    }
    Some(trimmed)
}

fn normalize_legacy_domains(raw_domains: Option<&Value>, primary_domain: &str) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for d in DEFAULT_LEGACY_EMAIL_DOMAINS {
        if *d != primary_domain && seen.insert((*d).to_owned()) {
            out.push((*d).to_owned());
        }
    }
    if let Some(arr) = raw_domains.and_then(Value::as_array) {
        for item in arr.iter().filter_map(Value::as_str) {
            if let Some(clean) = sanitize_domain(item) {
                if clean != primary_domain && seen.insert(clean.clone()) {
                    out.push(clean);
                }
            }
        }
    }
    out
}

pub(super) fn parse_stored_wechat_config(raw: Option<&Value>) -> WechatProjectConfig {
    let Some(obj) = raw.and_then(Value::as_object) else {
        return WechatProjectConfig::default();
    };
    let read_str = |m: &Map<String, Value>, k: &str| -> Option<String> {
        m.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };

    let open = obj
        .get("open")
        .and_then(Value::as_object)
        .map(|m| WechatOpenConfig {
            enabled: m.get("enabled").and_then(Value::as_bool).unwrap_or(false),
            app_id: read_str(m, "app_id")
                .or_else(|| read_str(m, "client_id"))
                .unwrap_or_default(),
            redirect_uri: read_str(m, "redirect_uri").unwrap_or_default(),
        })
        .unwrap_or_default();

    let miniprogram = obj
        .get("miniprogram")
        .and_then(Value::as_object)
        .map(|m| {
            let pseudo = read_str(m, "pseudo_email_domain")
                .and_then(|d| sanitize_domain(&d))
                .unwrap_or_else(|| DEFAULT_PSEUDO_EMAIL_DOMAIN.to_owned());
            let legacy = normalize_legacy_domains(m.get("legacy_email_domains"), &pseudo);
            WechatMiniProgramConfig {
                enabled: m.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                app_id: read_str(m, "app_id")
                    .or_else(|| read_str(m, "client_id"))
                    .unwrap_or_default(),
                pseudo_email_domain: pseudo,
                legacy_email_domains: legacy,
            }
        })
        .unwrap_or_default();

    let mp = obj
        .get("mp")
        .and_then(Value::as_object)
        .map(|m| {
            let scope = match read_str(m, "scope").as_deref() {
                Some("snsapi_base") => "snsapi_base".to_owned(),
                _ => DEFAULT_MP_OAUTH_SCOPE.to_owned(),
            };
            WechatMpConfig {
                enabled: m.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                app_id: read_str(m, "app_id")
                    .or_else(|| read_str(m, "client_id"))
                    .unwrap_or_default(),
                redirect_uri: read_str(m, "redirect_uri").unwrap_or_default(),
                scope,
            }
        })
        .unwrap_or_default();

    WechatProjectConfig {
        open,
        miniprogram,
        mp,
    }
}

pub(super) async fn load_wechat_project_config<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
) -> WechatProjectConfig {
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT config->'auth'->'wechat' FROM public.projects WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref],
                )
                .await
            {
                let val: Option<Value> = row.get(0);
                if val.is_some() {
                    return parse_stored_wechat_config(val.as_ref());
                }
            }
        }
    }
    let mem = state.load_auth_wechat_memory(project_ref);
    parse_stored_wechat_config(mem.as_ref())
}

pub(super) async fn persist_wechat_project_config<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    cfg: &WechatProjectConfig,
) -> Result<(), String> {
    let wechat_val = serde_json::to_value(cfg).map_err(|e| e.to_string())?;
    let external_patch = json!({
        "wechat": {
            "enabled": cfg.open.enabled,
            "client_id": cfg.open.app_id,
            "redirect_uri": cfg.open.redirect_uri,
            "auth_scheme": "oauth2",
        },
        "wechat_miniprogram": {
            "enabled": cfg.miniprogram.enabled,
            "client_id": cfg.miniprogram.app_id,
            "redirect_uri": "",
            "auth_scheme": "wechat_miniprogram",
        },
        "wechat_mp": {
            "enabled": cfg.mp.enabled,
            "client_id": cfg.mp.app_id,
            "redirect_uri": cfg.mp.redirect_uri,
            "auth_scheme": "oauth2",
        },
    });
    state.persist_auth_wechat_memory(project_ref, &wechat_val);
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            client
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
                             '{auth,wechat}',
                             $2::jsonb,
                             true
                         ),
                         '{auth,external}',
                         COALESCE(config->'auth'->'external', '{}'::jsonb) || $3::jsonb,
                         true
                     ),
                     updated_at = NOW()
                     WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref, &wechat_val, &external_patch],
                )
                .await
                .map_err(|e| format!("failed to persist WeChat project config: {e}"))?;
        }
    }
    Ok(())
}

pub async fn load_wechat_config_status<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
) -> Value {
    let cfg = load_wechat_project_config(state, project_ref).await;
    let open_sec = read_wechat_secret_plain(state, project_ref, WECHAT_OPEN_SECRET_NAME)
        .await
        .is_some();
    let mini_sec = read_wechat_secret_plain(state, project_ref, WECHAT_MINIPROGRAM_SECRET_NAME)
        .await
        .is_some();
    let mp_sec = read_wechat_secret_plain(state, project_ref, WECHAT_MP_SECRET_NAME)
        .await
        .is_some();

    let open_enabled = cfg.open.enabled && !cfg.open.app_id.is_empty() && open_sec;
    let mini_enabled = cfg.miniprogram.enabled && !cfg.miniprogram.app_id.is_empty() && mini_sec;
    let mp_enabled = cfg.mp.enabled && !cfg.mp.app_id.is_empty() && mp_sec;

    json!({
        "enabled": open_enabled || mini_enabled || mp_enabled,
        "open_enabled": open_enabled,
        "miniapp_enabled": mini_enabled,
        "mp_enabled": mp_enabled,
        "pseudo_email_domain": cfg.miniprogram.pseudo_email_domain,
        "legacy_email_domains": cfg.miniprogram.legacy_email_domains,
        "endpoints": {
            "miniprogram": "/auth/v1/wechat/miniprogram",
            "mp": "/auth/v1/wechat/mp",
            "open": "/auth/v1/wechat/open",
        },
        "open": {
            "enabled": open_enabled,
            "app_id": cfg.open.app_id,
            "redirect_uri": cfg.open.redirect_uri,
            "secret_configured": open_sec,
        },
        "miniprogram": {
            "enabled": mini_enabled,
            "app_id": cfg.miniprogram.app_id,
            "pseudo_email_domain": cfg.miniprogram.pseudo_email_domain,
            "legacy_email_domains": cfg.miniprogram.legacy_email_domains,
            "secret_configured": mini_sec,
        },
        "mp": {
            "enabled": mp_enabled,
            "app_id": cfg.mp.app_id,
            "redirect_uri": cfg.mp.redirect_uri,
            "scope": cfg.mp.scope,
            "secret_configured": mp_sec,
        },
    })
}

pub async fn read_wechat_studio_provider_entries<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
) -> Map<String, Value> {
    let status = load_wechat_config_status(state, project_ref).await;
    let mut out = Map::new();
    out.insert(
        "wechat".to_owned(),
        json!({
            "enabled": status["open"]["enabled"].as_bool().unwrap_or(false),
            "client_id": status["open"]["app_id"].as_str().unwrap_or(""),
            "redirect_uri": status["open"]["redirect_uri"].as_str().unwrap_or(""),
            "auth_scheme": "oauth2",
        }),
    );
    out.insert(
        "wechat_miniprogram".to_owned(),
        json!({
            "enabled": status["miniprogram"]["enabled"].as_bool().unwrap_or(false),
            "client_id": status["miniprogram"]["app_id"].as_str().unwrap_or(""),
            "redirect_uri": "/auth/v1/wechat/miniprogram",
            "auth_scheme": "wechat_miniprogram",
        }),
    );
    out.insert(
        "wechat_mp".to_owned(),
        json!({
            "enabled": status["mp"]["enabled"].as_bool().unwrap_or(false),
            "client_id": status["mp"]["app_id"].as_str().unwrap_or(""),
            "redirect_uri": status["mp"]["redirect_uri"].as_str().unwrap_or(""),
            "auth_scheme": "oauth2",
        }),
    );
    out
}

fn validate_app_id(raw: &str) -> Result<String, Response> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_WECHAT_APP_ID",
            "WeChat app_id / client_id must be 1..=64 ASCII alphanumeric, '_' or '-' characters",
        ));
    }
    Ok(trimmed.to_owned())
}

fn extract_str<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(s) = obj
            .get(*k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s);
        }
    }
    None
}

async fn apply_miniprogram_patch<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    cfg: &mut WechatProjectConfig,
    patch: &Map<String, Value>,
) -> Result<(), Response> {
    let enabled = patch
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        cfg.miniprogram.enabled = false;
        if patch.get("clear_secret").and_then(Value::as_bool) == Some(true) {
            delete_wechat_secret(state, project_ref, WECHAT_MINIPROGRAM_SECRET_NAME).await;
        }
        return Ok(());
    }

    let app_id = match extract_str(patch, &["app_id", "client_id", "appid"]) {
        Some(raw) => validate_app_id(raw)?,
        None if !cfg.miniprogram.app_id.is_empty() => cfg.miniprogram.app_id.clone(),
        None => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "MISSING_WECHAT_APP_ID",
                "Mini-Program app_id is required",
            ))
        }
    };

    let secret_opt = extract_str(patch, &["app_secret", "client_secret", "secret"]);
    let has_existing_secret =
        read_wechat_secret_plain(state, project_ref, WECHAT_MINIPROGRAM_SECRET_NAME)
            .await
            .is_some();
    if let Some(secret) = secret_opt {
        if secret.len() < 8 || secret.len() > 256 || secret.chars().any(char::is_control) {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_WECHAT_APP_SECRET",
                "Mini-Program app_secret must be 8..=256 characters without control characters",
            ));
        }
        write_wechat_secret(state, project_ref, WECHAT_MINIPROGRAM_SECRET_NAME, secret)
            .await
            .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e))?;
        let _ = sync_compat_edge_project_secret(
            state,
            project_ref,
            "WECHAT_MINIPROGRAM_APP_SECRET",
            secret,
        )
        .await;
    } else if !has_existing_secret {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "MISSING_WECHAT_APP_SECRET",
            "Mini-Program app_secret is required when enabling for the first time",
        ));
    }

    let _ =
        sync_compat_edge_project_secret(state, project_ref, "WECHAT_MINIPROGRAM_APP_ID", &app_id)
            .await;

    if let Some(raw_dom) = extract_str(patch, &["pseudo_email_domain"]) {
        let Some(clean_dom) = sanitize_domain(raw_dom) else {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_PSEUDO_EMAIL_DOMAIN",
                "pseudo_email_domain must be a valid lowercase DNS domain (e.g. wechat.com or wechat.supacloud.local)",
            ));
        };
        cfg.miniprogram.pseudo_email_domain = clean_dom;
    }
    if patch.contains_key("legacy_email_domains") || patch.contains_key("pseudo_email_domain") {
        cfg.miniprogram.legacy_email_domains = normalize_legacy_domains(
            patch.get("legacy_email_domains"),
            &cfg.miniprogram.pseudo_email_domain,
        );
    }

    cfg.miniprogram.app_id = app_id;
    cfg.miniprogram.enabled = true;
    Ok(())
}

async fn apply_open_patch<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    cfg: &mut WechatProjectConfig,
    patch: &Map<String, Value>,
) -> Result<(), Response> {
    let enabled = patch
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        cfg.open.enabled = false;
        if patch.get("clear_secret").and_then(Value::as_bool) == Some(true) {
            delete_wechat_secret(state, project_ref, WECHAT_OPEN_SECRET_NAME).await;
        }
        return Ok(());
    }

    let app_id = match extract_str(patch, &["app_id", "client_id", "appid"]) {
        Some(raw) => validate_app_id(raw)?,
        None if !cfg.open.app_id.is_empty() => cfg.open.app_id.clone(),
        None => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "MISSING_WECHAT_APP_ID",
                "WeChat Open Platform app_id is required",
            ))
        }
    };

    let secret_opt = extract_str(patch, &["app_secret", "client_secret", "secret"]);
    let has_existing_secret = read_wechat_secret_plain(state, project_ref, WECHAT_OPEN_SECRET_NAME)
        .await
        .is_some();
    if let Some(secret) = secret_opt {
        if secret.len() < 8 || secret.len() > 256 || secret.chars().any(char::is_control) {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_WECHAT_APP_SECRET",
                "WeChat Open Platform app_secret must be 8..=256 characters",
            ));
        }
        write_wechat_secret(state, project_ref, WECHAT_OPEN_SECRET_NAME, secret)
            .await
            .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e))?;
        let _ =
            sync_compat_edge_project_secret(state, project_ref, "WECHAT_OPEN_APP_SECRET", secret)
                .await;
    } else if !has_existing_secret {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "MISSING_WECHAT_APP_SECRET",
            "WeChat Open Platform app_secret is required when enabling for the first time",
        ));
    }

    let _ =
        sync_compat_edge_project_secret(state, project_ref, "WECHAT_OPEN_APP_ID", &app_id).await;
    if let Some(redir) = patch.get("redirect_uri").and_then(Value::as_str) {
        cfg.open.redirect_uri = redir.trim().to_owned();
    }
    cfg.open.app_id = app_id;
    cfg.open.enabled = true;
    Ok(())
}

async fn apply_mp_patch<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    cfg: &mut WechatProjectConfig,
    patch: &Map<String, Value>,
) -> Result<(), Response> {
    let enabled = patch
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        cfg.mp.enabled = false;
        if patch.get("clear_secret").and_then(Value::as_bool) == Some(true) {
            delete_wechat_secret(state, project_ref, WECHAT_MP_SECRET_NAME).await;
        }
        return Ok(());
    }

    let app_id = match extract_str(patch, &["app_id", "client_id", "appid"]) {
        Some(raw) => validate_app_id(raw)?,
        None if !cfg.mp.app_id.is_empty() => cfg.mp.app_id.clone(),
        None => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "MISSING_WECHAT_APP_ID",
                "WeChat Official Account (MP) app_id is required",
            ))
        }
    };

    let secret_opt = extract_str(patch, &["app_secret", "client_secret", "secret"]);
    let has_existing_secret = read_wechat_secret_plain(state, project_ref, WECHAT_MP_SECRET_NAME)
        .await
        .is_some();
    if let Some(secret) = secret_opt {
        if secret.len() < 8 || secret.len() > 256 || secret.chars().any(char::is_control) {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_WECHAT_APP_SECRET",
                "WeChat Official Account (MP) app_secret must be 8..=256 characters",
            ));
        }
        write_wechat_secret(state, project_ref, WECHAT_MP_SECRET_NAME, secret)
            .await
            .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e))?;
        let _ = sync_compat_edge_project_secret(state, project_ref, "WECHAT_MP_APP_SECRET", secret)
            .await;
    } else if !has_existing_secret {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "MISSING_WECHAT_APP_SECRET",
            "WeChat Official Account (MP) app_secret is required when enabling for the first time",
        ));
    }

    let _ = sync_compat_edge_project_secret(state, project_ref, "WECHAT_MP_APP_ID", &app_id).await;
    if let Some(redir) = patch.get("redirect_uri").and_then(Value::as_str) {
        cfg.mp.redirect_uri = redir.trim().to_owned();
    }
    if let Some(scope) = extract_str(patch, &["scope"]) {
        if !matches!(scope, "snsapi_base" | "snsapi_userinfo") {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_WECHAT_SCOPE",
                "WeChat Official Account scope must be 'snsapi_base' or 'snsapi_userinfo'",
            ));
        }
        cfg.mp.scope = scope.to_owned();
    }
    cfg.mp.app_id = app_id;
    cfg.mp.enabled = true;
    Ok(())
}

pub async fn get_auth_wechat<S: WechatAuthBrokerState>(
    state: Arc<S>,
    project_ref: String,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = state
        .authorize_project_route(&method, &uri, &headers, &project_ref)
        .await
    {
        return resp;
    }
    Json(load_wechat_config_status(&*state, &project_ref).await).into_response()
}

pub async fn post_auth_wechat<S: WechatAuthBrokerState>(
    state: Arc<S>,
    project_ref: String,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    payload: Value,
) -> Response {
    if let Err(resp) = state
        .authorize_project_route(&method, &uri, &headers, &project_ref)
        .await
    {
        return resp;
    }
    let Value::Object(obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "WeChat config must be a JSON object",
        );
    };

    let mut cfg = load_wechat_project_config(&*state, &project_ref).await;
    let mut touched_section = false;
    if let Some(open_patch) = obj.get("open").and_then(Value::as_object) {
        if let Err(resp) = apply_open_patch(&*state, &project_ref, &mut cfg, open_patch).await {
            return resp;
        }
        touched_section = true;
    }
    if let Some(mini_patch) = obj
        .get("miniprogram")
        .or_else(|| obj.get("miniapp"))
        .and_then(Value::as_object)
    {
        if let Err(resp) =
            apply_miniprogram_patch(&*state, &project_ref, &mut cfg, mini_patch).await
        {
            return resp;
        }
        touched_section = true;
    }
    if let Some(mp_patch) = obj.get("mp").and_then(Value::as_object) {
        if let Err(resp) = apply_mp_patch(&*state, &project_ref, &mut cfg, mp_patch).await {
            return resp;
        }
        touched_section = true;
    }

    if !touched_section {
        let variant = obj
            .get("variant")
            .or_else(|| obj.get("type"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_else(|| "open".to_owned());
        let res = match variant.as_str() {
            "miniprogram" | "mini" | "miniapp" | "wechat_miniprogram" => {
                apply_miniprogram_patch(&*state, &project_ref, &mut cfg, &obj).await
            }
            "mp" | "wechat_mp" => apply_mp_patch(&*state, &project_ref, &mut cfg, &obj).await,
            _ => apply_open_patch(&*state, &project_ref, &mut cfg, &obj).await,
        };
        if let Err(resp) = res {
            return resp;
        }
    }

    if let Err(err) = persist_wechat_project_config(&*state, &project_ref, &cfg).await {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", err);
    }
    Json(load_wechat_config_status(&*state, &project_ref).await).into_response()
}

pub async fn post_auth_wechat_miniprogram<S: WechatAuthBrokerState>(
    state: Arc<S>,
    project_ref: String,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    payload: Value,
) -> Response {
    if let Err(resp) = state
        .authorize_project_route(&method, &uri, &headers, &project_ref)
        .await
    {
        return resp;
    }
    let Value::Object(obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Mini-Program WeChat config must be a JSON object",
        );
    };
    let mut cfg = load_wechat_project_config(&*state, &project_ref).await;
    if let Err(resp) = apply_miniprogram_patch(&*state, &project_ref, &mut cfg, &obj).await {
        return resp;
    }
    if let Err(err) = persist_wechat_project_config(&*state, &project_ref, &cfg).await {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", err);
    }
    let status = load_wechat_config_status(&*state, &project_ref).await;
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "provider": "wechat_miniprogram",
        "id": "wechat_miniprogram",
        "enabled": status["miniprogram"]["enabled"],
        "endpoint": "/auth/v1/wechat/miniprogram",
        "config": status["miniprogram"],
    }))
    .into_response()
}

pub async fn post_auth_wechat_open<S: WechatAuthBrokerState>(
    state: Arc<S>,
    project_ref: String,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    payload: Value,
) -> Response {
    if let Err(resp) = state
        .authorize_project_route(&method, &uri, &headers, &project_ref)
        .await
    {
        return resp;
    }
    let Value::Object(obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "WeChat Open Platform config must be a JSON object",
        );
    };
    let mut cfg = load_wechat_project_config(&*state, &project_ref).await;
    if let Err(resp) = apply_open_patch(&*state, &project_ref, &mut cfg, &obj).await {
        return resp;
    }
    if let Err(err) = persist_wechat_project_config(&*state, &project_ref, &cfg).await {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", err);
    }
    let status = load_wechat_config_status(&*state, &project_ref).await;
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "provider": "wechat",
        "id": "wechat",
        "enabled": status["open"]["enabled"],
        "endpoint": "/auth/v1/wechat/open",
        "config": status["open"],
    }))
    .into_response()
}

pub async fn post_auth_wechat_mp<S: WechatAuthBrokerState>(
    state: Arc<S>,
    project_ref: String,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    payload: Value,
) -> Response {
    if let Err(resp) = state
        .authorize_project_route(&method, &uri, &headers, &project_ref)
        .await
    {
        return resp;
    }
    let Value::Object(obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "WeChat Official Account (MP) config must be a JSON object",
        );
    };
    let mut cfg = load_wechat_project_config(&*state, &project_ref).await;
    if let Err(resp) = apply_mp_patch(&*state, &project_ref, &mut cfg, &obj).await {
        return resp;
    }
    if let Err(err) = persist_wechat_project_config(&*state, &project_ref, &cfg).await {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", err);
    }
    let status = load_wechat_config_status(&*state, &project_ref).await;
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "provider": "wechat_mp",
        "id": "wechat_mp",
        "enabled": status["mp"]["enabled"],
        "endpoint": "/auth/v1/wechat/mp",
        "config": status["mp"],
    }))
    .into_response()
}

pub async fn upsert_wechat_studio_provider<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    provider_key: &str,
    patch: &Map<String, Value>,
) -> Result<Value, Response> {
    let normalized = provider_key.trim().to_ascii_lowercase();
    let mut cfg = load_wechat_project_config(state, project_ref).await;
    match normalized.as_str() {
        "wechat_miniprogram" | "wechat_mini" => {
            apply_miniprogram_patch(state, project_ref, &mut cfg, patch).await?;
        }
        "wechat_mp" => {
            apply_mp_patch(state, project_ref, &mut cfg, patch).await?;
        }
        "wechat" | "wechat_open" => {
            apply_open_patch(state, project_ref, &mut cfg, patch).await?;
        }
        _ => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_WECHAT_PROVIDER",
                "Unsupported WeChat provider key",
            ))
        }
    }
    persist_wechat_project_config(state, project_ref, &cfg)
        .await
        .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e))?;
    let status = load_wechat_config_status(state, project_ref).await;
    let (enabled, client_id, redirect_uri) = match normalized.as_str() {
        "wechat_miniprogram" | "wechat_mini" => (
            status["miniprogram"]["enabled"].as_bool().unwrap_or(false),
            status["miniprogram"]["app_id"].as_str().unwrap_or(""),
            "/auth/v1/wechat/miniprogram",
        ),
        "wechat_mp" => (
            status["mp"]["enabled"].as_bool().unwrap_or(false),
            status["mp"]["app_id"].as_str().unwrap_or(""),
            status["mp"]["redirect_uri"].as_str().unwrap_or(""),
        ),
        _ => (
            status["open"]["enabled"].as_bool().unwrap_or(false),
            status["open"]["app_id"].as_str().unwrap_or(""),
            status["open"]["redirect_uri"].as_str().unwrap_or(""),
        ),
    };
    Ok(json!({
        "id": provider_key,
        "provider": provider_key,
        "name": provider_key,
        "enabled": enabled,
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "secret_configured": true,
    }))
}

pub async fn disable_wechat_studio_provider<S: WechatAuthBrokerState>(
    state: &S,
    project_ref: &str,
    provider_key: &str,
) -> Result<Value, Response> {
    let normalized = provider_key.trim().to_ascii_lowercase();
    let mut cfg = load_wechat_project_config(state, project_ref).await;
    match normalized.as_str() {
        "wechat_miniprogram" | "wechat_mini" => {
            cfg.miniprogram.enabled = false;
            delete_wechat_secret(state, project_ref, WECHAT_MINIPROGRAM_SECRET_NAME).await;
        }
        "wechat_mp" => {
            cfg.mp.enabled = false;
            delete_wechat_secret(state, project_ref, WECHAT_MP_SECRET_NAME).await;
        }
        _ => {
            cfg.open.enabled = false;
            delete_wechat_secret(state, project_ref, WECHAT_OPEN_SECRET_NAME).await;
        }
    }
    persist_wechat_project_config(state, project_ref, &cfg)
        .await
        .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e))?;
    Ok(json!({
        "ok": true,
        "id": provider_key,
        "provider": provider_key,
        "enabled": false,
    }))
}
