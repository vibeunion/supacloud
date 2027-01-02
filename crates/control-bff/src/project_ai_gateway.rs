//! Project AI Gateway configuration control routes backed by the control-plane
//! BFF store. Mirrors the data-gateway governance contract with monotonic
//! revisions, five-revision rollback history, and secret-redacted read views.

use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;

const MAX_REVISION_HISTORY: usize = 5;

fn default_ai_gateway_config() -> Value {
    json!({
        "enabled": false,
        "revision": 0,
        "rateLimitRpm": 120,
        "requestTimeoutMs": 60_000,
        "circuitBreakerCooldownMs": 30_000,
        "allowPrivateUpstream": false,
        "upstreams": [],
        "routes": [],
        "virtualKeys": [],
        "hooks": {
            "enabled": false,
            "timeoutMs": 1_500,
            "failOpen": true
        }
    })
}

fn redact_ai_gateway_config(config: &Value) -> Value {
    let mut redacted = config.clone();
    let Some(root) = redacted.as_object_mut() else {
        return redacted;
    };
    if let Some(upstreams) = root.get_mut("upstreams").and_then(Value::as_array_mut) {
        for upstream in upstreams {
            let Some(entry) = upstream.as_object_mut() else {
                continue;
            };
            if entry
                .get("apiKey")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.trim().is_empty())
            {
                entry.insert("apiKey".to_owned(), Value::String("***".to_owned()));
            }
        }
    }
    if let Some(hooks) = root.get_mut("hooks").and_then(Value::as_object_mut) {
        if hooks
            .get("internalToken")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.trim().is_empty())
        {
            hooks.insert("internalToken".to_owned(), Value::String("***".to_owned()));
        }
    }
    redacted
}

fn config_revision(config: &Value) -> u64 {
    config
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or_default()
}

fn next_revision(previous: u64, requested: u64) -> u64 {
    if requested > previous {
        requested
    } else {
        previous.saturating_add(1)
    }
}

fn protect_secret_field(
    raw: &str,
    previous_val: Option<&str>,
    encryption_key: &str,
) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed == "***" {
        return Ok(previous_val.unwrap_or_default().to_owned());
    }
    if trimmed.is_empty()
        || trimmed.starts_with("enc:v2:")
        || trimmed.starts_with("env:")
        || trimmed.starts_with("secret:")
    {
        return Ok(trimmed.to_owned());
    }
    if encryption_key.len() < 32 {
        return Ok(trimmed.to_owned());
    }
    supacloud_runtime_core::security::encrypt_secret_envelope_v2(trimmed, encryption_key, None)
        .map_err(|e| format!("failed to encrypt AI gateway secret: {e}"))
}

fn protect_ai_gateway_secrets(
    config: &mut Value,
    previous: Option<&Value>,
    encryption_key: &str,
) -> Result<(), String> {
    let Some(root) = config.as_object_mut() else {
        return Ok(());
    };
    if let Some(upstreams) = root.get_mut("upstreams").and_then(Value::as_array_mut) {
        let prev_upstreams = previous
            .and_then(|p| p.get("upstreams"))
            .and_then(Value::as_array);
        for upstream in upstreams {
            let Some(entry) = upstream.as_object_mut() else {
                continue;
            };
            let id = entry.get("id").and_then(Value::as_str);
            let prev_key = id.and_then(|target_id| {
                prev_upstreams.and_then(|arr| {
                    arr.iter()
                        .find(|u| u.get("id").and_then(Value::as_str) == Some(target_id))
                        .and_then(|u| u.get("apiKey"))
                        .and_then(Value::as_str)
                })
            });
            if let Some(raw_key) = entry
                .get("apiKey")
                .and_then(Value::as_str)
                .map(str::to_owned)
            {
                let protected = protect_secret_field(&raw_key, prev_key, encryption_key)?;
                entry.insert("apiKey".to_owned(), Value::String(protected));
            }
        }
    }
    if let Some(hooks) = root.get_mut("hooks").and_then(Value::as_object_mut) {
        let prev_tok = previous
            .and_then(|p| p.get("hooks"))
            .and_then(|h| h.get("internalToken"))
            .and_then(Value::as_str);
        if let Some(raw_tok) = hooks
            .get("internalToken")
            .and_then(Value::as_str)
            .map(str::to_owned)
        {
            let protected = protect_secret_field(&raw_tok, prev_tok, encryption_key)?;
            hooks.insert("internalToken".to_owned(), Value::String(protected));
        }
    }
    Ok(())
}

async fn load_ai_gateway_state_pg(
    state: &ControlBffState,
    project_ref: &str,
) -> Option<(Option<Value>, Vec<Value>)> {
    let pool = state.meta_pool.as_ref()?;
    let client = pool.inner().get().await.ok()?;
    let row = client
        .query_opt(
            "SELECT config->'ai_gateway' FROM public.projects WHERE ref = $1 AND deleted_at IS NULL",
            &[&project_ref],
        )
        .await
        .ok()??;
    let envelope: Value = row.get::<_, Option<Value>>(0)?;
    let current = envelope.get("current").cloned();
    let history = envelope
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Some((current, history))
}

async fn save_ai_gateway_state_pg(
    state: &ControlBffState,
    project_ref: &str,
    current: &Value,
    history: &[Value],
) {
    let Some(pool) = state.meta_pool.as_ref() else {
        return;
    };
    let Ok(client) = pool.inner().get().await else {
        return;
    };
    let envelope = json!({
        "current": current,
        "history": history,
    });
    let _ = client
        .execute(
            "UPDATE public.projects
             SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{ai_gateway}', $2::jsonb, true),
                 updated_at = NOW()
             WHERE ref = $1 AND deleted_at IS NULL",
            &[&project_ref, &envelope],
        )
        .await;
}

async fn sync_ai_gateway_to_dataplane(state: &ControlBffState, project_ref: &str, stored: &Value) {
    if state
        .tenants_dir
        .join(format!("{project_ref}.env"))
        .is_file()
    {
        if let Ok(compact) = serde_json::to_string(stored) {
            let mut updates = std::collections::BTreeMap::new();
            updates.insert("SUPACLOUD_AI_GATEWAY_CONFIG".to_owned(), compact);
            let _ = supacloud_fs_authority::tenant_env::upsert_tenant_env_keys(
                &state.tenants_dir,
                project_ref,
                &updates,
            );
        }
    }
    let base = state.data_gateway_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return;
    }
    let url = format!("{base}/internal/v1/projects/{project_ref}/ai/config");
    let mut req = state
        .http
        .post(url)
        .timeout(std::time::Duration::from_secs(2))
        .json(stored);
    if let Some(tok) = state
        .gateway_admin_token
        .as_deref()
        .or(state.master_token.as_deref())
        .filter(|t| !t.trim().is_empty())
    {
        req = req
            .header("x-supacloud-internal-auth", tok)
            .bearer_auth(tok);
    }
    let _ = req.send().await;
}

pub async fn get_ai_gateway_config(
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
    let config =
        if let Some((Some(current), _)) = load_ai_gateway_state_pg(&state, &project_ref).await {
            current
        } else {
            state
                .mem
                .lock()
                .ai_gateway_configs
                .get(&project_ref)
                .cloned()
                .unwrap_or_else(default_ai_gateway_config)
        };
    Json(redact_ai_gateway_config(&config)).into_response()
}

pub async fn upsert_ai_gateway_config(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Value::Object(mut object) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "AI Gateway config must be a JSON object",
        );
    };

    let pg_state = load_ai_gateway_state_pg(&state, &project_ref).await;
    let (previous, mut history) = {
        let guard = state.mem.lock();
        let prev = pg_state
            .as_ref()
            .and_then(|(c, _)| c.clone())
            .or_else(|| guard.ai_gateway_configs.get(&project_ref).cloned());
        let hist = pg_state
            .as_ref()
            .map(|(_, h)| h.clone())
            .unwrap_or_else(|| {
                guard
                    .ai_gateway_config_history
                    .get(&project_ref)
                    .cloned()
                    .unwrap_or_default()
            });
        (prev, hist)
    };
    let previous_revision = previous.as_ref().map(config_revision).unwrap_or_default();
    let requested_revision = object
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let revision = next_revision(previous_revision, requested_revision);
    object.insert("revision".to_owned(), json!(revision));
    let mut stored = Value::Object(object);
    if let Err(err) = protect_ai_gateway_secrets(
        &mut stored,
        previous.as_ref(),
        &state.secrets_encryption_key,
    ) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", err);
    }

    if let Some(prev) = previous {
        if history.len() >= MAX_REVISION_HISTORY {
            history.remove(0);
        }
        history.push(prev);
    }
    {
        let mut guard = state.mem.lock();
        guard
            .ai_gateway_config_history
            .insert(project_ref.clone(), history.clone());
        guard
            .ai_gateway_configs
            .insert(project_ref.clone(), stored.clone());
    }
    save_ai_gateway_state_pg(&state, &project_ref, &stored, &history).await;
    sync_ai_gateway_to_dataplane(&state, &project_ref, &stored).await;
    Json(redact_ai_gateway_config(&stored)).into_response()
}

#[derive(Debug, Deserialize, Default)]
pub struct RollbackBody {
    #[serde(rename = "targetRevision", alias = "target_revision")]
    pub target_revision: Option<u64>,
}

pub async fn rollback_ai_gateway_config(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Option<Json<RollbackBody>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let target_revision = body.and_then(|Json(body)| body.target_revision);
    let pg_state = load_ai_gateway_state_pg(&state, &project_ref).await;
    let (current, history) = {
        let guard = state.mem.lock();
        let cur = pg_state
            .as_ref()
            .and_then(|(c, _)| c.clone())
            .or_else(|| guard.ai_gateway_configs.get(&project_ref).cloned());
        let hist = pg_state
            .as_ref()
            .map(|(_, h)| h.clone())
            .unwrap_or_else(|| {
                guard
                    .ai_gateway_config_history
                    .get(&project_ref)
                    .cloned()
                    .unwrap_or_default()
            });
        (cur, hist)
    };
    let Some(current) = current else {
        return json_error(
            StatusCode::NOT_FOUND,
            "404",
            "AI Gateway config has not been configured for this project",
        );
    };
    let Some(candidate) = (match target_revision {
        Some(revision) => history
            .iter()
            .rev()
            .find(|item| config_revision(item) == revision)
            .cloned(),
        None => history.last().cloned(),
    }) else {
        return json_error(
            StatusCode::NOT_FOUND,
            "404",
            "Requested AI Gateway config revision was not found",
        );
    };

    let revision = current
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or_default()
        .saturating_add(1);
    let mut restored = candidate.as_object().cloned().unwrap_or_else(Map::new);
    restored.insert("revision".to_owned(), json!(revision));
    let stored = Value::Object(restored);
    {
        let mut guard = state.mem.lock();
        guard
            .ai_gateway_configs
            .insert(project_ref.clone(), stored.clone());
    }
    save_ai_gateway_state_pg(&state, &project_ref, &stored, &history).await;
    sync_ai_gateway_to_dataplane(&state, &project_ref, &stored).await;
    Json(redact_ai_gateway_config(&stored)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacted_view_hides_plaintext_secret_fields() {
        let config = json!({
            "enabled": true,
            "revision": 2,
            "upstreams": [
                { "id": "openai", "apiKey": "sk-live-secret", "apiKeySecretRef": "secret:openai" }
            ],
            "hooks": { "internalToken": "hook-secret-token" }
        });
        let redacted = redact_ai_gateway_config(&config);
        assert_eq!(redacted["upstreams"][0]["apiKey"], json!("***"));
        assert_eq!(
            redacted["upstreams"][0]["apiKeySecretRef"],
            json!("secret:openai")
        );
        assert_eq!(redacted["hooks"]["internalToken"], json!("***"));
    }

    #[test]
    fn revisions_are_monotonic_across_upserts() {
        assert_eq!(next_revision(0, 3), 3);
        assert_eq!(next_revision(3, 3), 4);
        assert_eq!(next_revision(3, 2), 4);
    }
}
