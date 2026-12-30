use super::provider::*;
use super::*;

pub(super) async fn load_auth_object<S: AuthBrokerState>(state: &S, project_ref: &str) -> Value {
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT config->'auth' FROM projects WHERE ref = $1",
                    &[&project_ref],
                )
                .await
            {
                let value: Option<Value> = row.get(0);
                if let Some(value) = value.filter(Value::is_object) {
                    return value;
                }
            }
        }
    }
    let (sms, hooks) = state.load_auth_sms_memory(project_ref);
    let mut auth = Map::new();
    if let Some(sms) = sms {
        auth.insert("sms".to_owned(), sms);
    }
    if let Some(hooks) = hooks {
        auth.insert("hooks".to_owned(), Value::Object(hooks));
    }
    Value::Object(auth)
}

pub(super) async fn persist_auth_sms<S: AuthBrokerState>(
    state: &S,
    project_ref: &str,
    sms: &Value,
    hook: &Value,
    external_phone_enabled: bool,
    sms_otp_exp_seconds: Option<u32>,
) {
    state.persist_auth_sms_memory(project_ref, sms, hook);
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            let otp_exp_i32 = sms_otp_exp_seconds.and_then(|secs| i32::try_from(secs).ok());
            let _ = client
                .execute(
                    "UPDATE projects SET config = CASE
                       WHEN $5::integer IS NOT NULL THEN jsonb_set(
                         jsonb_set(
                           jsonb_set(
                             jsonb_set(
                               jsonb_set(COALESCE(config, '{}'::jsonb), '{auth}', COALESCE(config->'auth', '{}'::jsonb), true),
                               '{auth,sms}', $2::jsonb, true),
                             '{auth,hooks,send_sms_hook}', $3::jsonb, true),
                           '{auth,external_phone_enabled}', to_jsonb($4::boolean), true),
                         '{auth,sms_otp_exp}', to_jsonb($5::integer), true)
                       ELSE jsonb_set(
                         jsonb_set(
                           jsonb_set(
                             jsonb_set(COALESCE(config, '{}'::jsonb), '{auth}', COALESCE(config->'auth', '{}'::jsonb), true),
                             '{auth,sms}', $2::jsonb, true),
                           '{auth,hooks,send_sms_hook}', $3::jsonb, true),
                         '{auth,external_phone_enabled}', to_jsonb($4::boolean), true)
                     END,
                     updated_at = NOW()
                     WHERE ref = $1",
                    &[&project_ref, sms, hook, &external_phone_enabled, &otp_exp_i32],
                )
                .await;
        }
    }
}

pub(super) fn effective_secrets_key<S: AuthBrokerState>(state: &S) -> String {
    let key = state.secrets_encryption_key();
    if key.len() >= 32 {
        key.to_owned()
    } else {
        // Tests and lightweight deployments may pass a short key; derive a
        // deterministic 64-char key so encrypt/decrypt always round-trips.
        sha256_hex(key)
    }
}

fn control_secret_envelope_context(project_ref: &str, scope: &str, name: &str) -> EnvelopeContext {
    EnvelopeContext {
        project_ref: Some(project_ref.to_owned()),
        scope: Some(scope.to_owned()),
        name: Some(name.to_owned()),
        purpose: None,
    }
}

pub(super) async fn read_control_secret_plain<S: AuthBrokerState>(
    state: &S,
    project_ref: &str,
    scope: &str,
    name: &str,
) -> Option<String> {
    let key = effective_secrets_key(state);
    let legacy_key = supacloud_meta_db::crypto::previous_secrets_encryption_key_from_env();
    let ctx = control_secret_envelope_context(project_ref, scope, name);
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT value_encrypted FROM project_control_secrets
                     WHERE project_ref = $1 AND scope = $2 AND name = $3",
                    &[&project_ref, &scope, &name],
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
                    return Some(plain);
                }
            }
        }
    }
    let encrypted = state.read_control_secret_ciphertext_memory(project_ref, scope, name);
    encrypted.and_then(|enc| {
        decrypt_secret_with_context_if_needed(&enc, &key, legacy_key.as_deref(), Some(&ctx)).ok()
    })
}

pub(super) async fn write_control_secret<S: AuthBrokerState>(
    state: &S,
    project_ref: &str,
    scope: &str,
    name: &str,
    plain: &str,
) -> Result<(), String> {
    let key = effective_secrets_key(state);
    let ctx = control_secret_envelope_context(project_ref, scope, name);
    let encrypted = encrypt_secret_with_context_if_needed(plain, &key, Some(&ctx))
        .map_err(|e| e.to_string())?;
    state.write_control_secret_ciphertext_memory(project_ref, scope, name, encrypted.clone());
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            let _ = client
                .execute(
                    "INSERT INTO project_control_secrets (project_ref, scope, name, value_encrypted, updated_at)
                     VALUES ($1, $2, $3, $4, NOW())
                     ON CONFLICT (project_ref, scope, name)
                     DO UPDATE SET value_encrypted = EXCLUDED.value_encrypted, updated_at = NOW()",
                    &[&project_ref, &scope, &name, &encrypted],
                )
                .await;
        }
    }
    Ok(())
}

pub(super) async fn secret_configured<S: AuthBrokerState>(
    state: &S,
    project_ref: &str,
    scope: &str,
    name: &str,
) -> bool {
    read_control_secret_plain(state, project_ref, scope, name)
        .await
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

pub(super) fn config_response(
    sms: &TencentSmsConfig,
    secret_id_configured: bool,
    secret_key_configured: bool,
    hook_configured: bool,
) -> Value {
    let metadata_configured = sms.provider == SMS_PROVIDER_TENCENT_CLOUD
        && !sms.region.trim().is_empty()
        && !sms.sms_sdk_app_id.trim().is_empty()
        && ((!sms.sign_name.trim().is_empty() && !sms.template_id.trim().is_empty())
            || !sms.international_template_id.trim().is_empty());
    let enabled =
        metadata_configured && secret_id_configured && secret_key_configured && hook_configured;
    json!({
        "provider": sms.provider,
        "enabled": enabled,
        "region": sms.region,
        "sms_sdk_app_id": sms.sms_sdk_app_id,
        "sign_name": sms.sign_name,
        "template_id": sms.template_id,
        "international_template_id": sms.international_template_id,
        "international_sign_name": sms.international_sign_name,
        "international_sender_id": sms.international_sender_id,
        "otp_validity_minutes": sms.otp_validity_minutes,
        "secret_id_configured": secret_id_configured,
        "secret_key_configured": secret_key_configured,
        "hook_configured": hook_configured,
    })
}

pub(super) async fn read_config_response<S: AuthBrokerState>(
    state: &S,
    project_ref: &str,
) -> Value {
    let auth = load_auth_object(state, project_ref).await;
    let sms = read_sms_config(&auth);
    let secret_id_configured = secret_configured(
        state,
        project_ref,
        SMS_PROVIDER_SCOPE,
        TENCENT_SECRET_ID_NAME,
    )
    .await;
    let secret_key_configured = secret_configured(
        state,
        project_ref,
        SMS_PROVIDER_SCOPE,
        TENCENT_SECRET_KEY_NAME,
    )
    .await;
    let hook_configured = secret_configured(
        state,
        project_ref,
        AUTH_HOOK_SCOPE,
        SEND_SMS_HOOK_SECRET_NAME,
    )
    .await;
    config_response(
        &sms,
        secret_id_configured,
        secret_key_configured,
        hook_configured,
    )
}

const REPLAY_CLEANUP_TTL_SECONDS: u64 = 600;
const MAX_REPLAY_CACHE_ENTRIES: usize = 16_384;

const ENSURE_WEBHOOK_REPLAY_GUARDS_SQL: &str = "
CREATE TABLE IF NOT EXISTS public.supacloud_webhook_replay_guards (
    project_ref TEXT NOT NULL,
    webhook_id TEXT NOT NULL,
    expires_at_secs BIGINT NOT NULL,
    PRIMARY KEY (project_ref, webhook_id)
);
CREATE INDEX IF NOT EXISTS idx_supacloud_webhook_replay_guards_exp
    ON public.supacloud_webhook_replay_guards (expires_at_secs);
";

pub(super) async fn consume_webhook_id<S: AuthBrokerState>(
    state: &S,
    project_ref: &str,
    webhook_id: &str,
) -> bool {
    if !WEBHOOK_ID_PATTERN.is_match(webhook_id) {
        return false;
    }
    let now = now_secs().max(0) as u64;
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            if client
                .batch_execute(ENSURE_WEBHOOK_REPLAY_GUARDS_SQL)
                .await
                .is_ok()
            {
                let now_i64 = i64::try_from(now).unwrap_or(i64::MAX);
                let exp_i64 = i64::try_from(now.saturating_add(REPLAY_CLEANUP_TTL_SECONDS))
                    .unwrap_or(i64::MAX);
                let _ = client
                    .execute(
                        "DELETE FROM public.supacloud_webhook_replay_guards
                         WHERE expires_at_secs <= $1",
                        &[&now_i64],
                    )
                    .await;
                if let Ok(inserted) = client
                    .execute(
                        "INSERT INTO public.supacloud_webhook_replay_guards
                            (project_ref, webhook_id, expires_at_secs)
                         VALUES ($1, $2, $3)
                         ON CONFLICT (project_ref, webhook_id) DO UPDATE
                         SET expires_at_secs = EXCLUDED.expires_at_secs
                         WHERE public.supacloud_webhook_replay_guards.expires_at_secs <= $4",
                        &[&project_ref, &webhook_id, &exp_i64, &now_i64],
                    )
                    .await
                {
                    return inserted > 0;
                }
            }
        }
    }
    state.with_sms_hook_replays(|replays| {
        replays.retain(|_, seen| now.saturating_sub(*seen) <= REPLAY_CLEANUP_TTL_SECONDS);
        let key = (project_ref.to_owned(), webhook_id.to_owned());
        if replays.contains_key(&key) {
            return false;
        }
        if replays.len() >= MAX_REPLAY_CACHE_ENTRIES {
            if let Some(oldest_key) = replays
                .iter()
                .min_by_key(|(_, seen)| **seen)
                .map(|(existing_key, _)| existing_key.clone())
            {
                replays.remove(&oldest_key);
            }
        }
        replays.insert(key, now);
        true
    })
}

pub(super) async fn release_webhook_id<S: AuthBrokerState>(
    state: &S,
    project_ref: &str,
    webhook_id: &str,
) {
    if let Some(pool) = state.meta_pool() {
        if let Ok(client) = pool.inner().get().await {
            let _ = client
                .execute(
                    "DELETE FROM public.supacloud_webhook_replay_guards
                     WHERE project_ref = $1 AND webhook_id = $2",
                    &[&project_ref, &webhook_id],
                )
                .await;
        }
    }
    state.with_sms_hook_replays(|replays| {
        replays.remove(&(project_ref.to_owned(), webhook_id.to_owned()));
    });
}
