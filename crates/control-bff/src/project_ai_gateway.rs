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
    let config = state
        .mem
        .lock()
        .ai_gateway_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(default_ai_gateway_config);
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

    let mut guard = state.mem.lock();
    let previous = guard.ai_gateway_configs.get(&project_ref).cloned();
    let previous_revision = previous.as_ref().map(config_revision).unwrap_or_default();
    let requested_revision = object
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let revision = next_revision(previous_revision, requested_revision);
    object.insert("revision".to_owned(), json!(revision));
    let stored = Value::Object(object);

    if let Some(previous) = previous {
        let history = guard
            .ai_gateway_config_history
            .entry(project_ref.clone())
            .or_default();
        if history.len() >= MAX_REVISION_HISTORY {
            history.remove(0);
        }
        history.push(previous);
    }
    guard.ai_gateway_configs.insert(project_ref, stored.clone());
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
    let mut guard = state.mem.lock();
    let Some(current) = guard.ai_gateway_configs.get(&project_ref).cloned() else {
        return json_error(
            StatusCode::NOT_FOUND,
            "404",
            "AI Gateway config has not been configured for this project",
        );
    };
    let Some(candidate) = guard
        .ai_gateway_config_history
        .get(&project_ref)
        .and_then(|history| match target_revision {
            Some(revision) => history
                .iter()
                .rev()
                .find(|item| config_revision(item) == revision)
                .cloned(),
            None => history.last().cloned(),
        })
    else {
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
    guard.ai_gateway_configs.insert(project_ref, stored.clone());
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
