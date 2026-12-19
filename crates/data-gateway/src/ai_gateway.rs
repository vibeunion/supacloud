//! Rust AI Gateway Data-Plane: Multi-provider OpenAI / Anthropic failover,
//! zero-buffering SSE token stream passthrough, `governor` GCRA RPM limiting,
//! and `runtime-core::ssrf` outbound egress protection.

use crate::server::DataGatewayState;
use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use dashmap::DashMap;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use supacloud_runtime_core::ssrf::resolve_and_validate_outbound_url;
use uuid::Uuid;

const RETRYABLE_UPSTREAM_STATUSES: &[u16] = &[408, 429, 500, 502, 503, 504];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AiProviderKind {
    Openai,
    Anthropic,
    Gemini,
    Deepseek,
    Openrouter,
    Custom,
}

impl AiProviderKind {
    pub const fn default_base_url(self) -> &'static str {
        match self {
            Self::Openai => "https://api.openai.com/v1",
            Self::Anthropic => "https://api.anthropic.com/v1",
            Self::Gemini => "https://generativelanguage.googleapis.com/v1beta/openai",
            Self::Deepseek => "https://api.deepseek.com/v1",
            Self::Openrouter => "https://openrouter.ai/api/v1",
            Self::Custom => "",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUpstreamEntry {
    pub id: String,
    pub provider: AiProviderKind,
    #[serde(default)]
    pub base_url: Option<String>,
    pub api_key: String,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub priority: i32,
}

const fn default_enabled() -> bool {
    true
}

const fn default_rpm() -> u32 {
    120
}

const fn default_timeout_ms() -> u64 {
    60_000
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAiGatewayConfig {
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default = "default_rpm")]
    pub rate_limit_rpm: u32,
    #[serde(default = "default_timeout_ms")]
    pub request_timeout_ms: u64,
    #[serde(default)]
    pub allow_private_upstream: bool,
    #[serde(default)]
    pub upstreams: Vec<AiUpstreamEntry>,
}

impl Default for ProjectAiGatewayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            rate_limit_rpm: default_rpm(),
            request_timeout_ms: default_timeout_ms(),
            allow_private_upstream: false,
            upstreams: Vec::new(),
        }
    }
}

/// Redacted view returned by `GET /internal/v1/projects/:ref/ai/config` so plaintext API keys never leak.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedProjectAiGatewayConfig {
    pub enabled: bool,
    pub rate_limit_rpm: u32,
    pub request_timeout_ms: u64,
    pub allow_private_upstream: bool,
    pub upstream_count: usize,
    pub providers: Vec<String>,
}

pub struct AiGatewayRegistry {
    configs: DashMap<String, Arc<ProjectAiGatewayConfig>>,
    env_allow_private_upstream: bool,
}

impl Default for AiGatewayRegistry {
    fn default() -> Self {
        Self::from_env()
    }
}

impl AiGatewayRegistry {
    pub fn from_env() -> Self {
        let env_allow_private_upstream = std::env::var("AI_GATEWAY_ALLOW_PRIVATE_UPSTREAM")
            .ok()
            .is_some_and(|v| {
                matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
            });
        Self {
            configs: DashMap::new(),
            env_allow_private_upstream,
        }
    }

    pub fn upsert_config(&self, project_ref: &str, mut cfg: ProjectAiGatewayConfig) {
        cfg.rate_limit_rpm = cfg.rate_limit_rpm.clamp(1, 100_000);
        cfg.request_timeout_ms = cfg.request_timeout_ms.clamp(1_000, 300_000);
        cfg.upstreams.sort_by_key(|u| u.priority);
        self.configs.insert(project_ref.to_owned(), Arc::new(cfg));
    }

    pub fn get_config(&self, project_ref: &str) -> Option<Arc<ProjectAiGatewayConfig>> {
        self.configs.get(project_ref).map(|c| Arc::clone(c.value()))
    }

    pub fn redacted_view(&self, project_ref: &str) -> RedactedProjectAiGatewayConfig {
        let Some(cfg) = self.get_config(project_ref) else {
            return RedactedProjectAiGatewayConfig {
                enabled: false,
                rate_limit_rpm: default_rpm(),
                request_timeout_ms: default_timeout_ms(),
                allow_private_upstream: self.env_allow_private_upstream,
                upstream_count: 0,
                providers: Vec::new(),
            };
        };
        RedactedProjectAiGatewayConfig {
            enabled: cfg.enabled,
            rate_limit_rpm: cfg.rate_limit_rpm,
            request_timeout_ms: cfg.request_timeout_ms,
            allow_private_upstream: cfg.allow_private_upstream || self.env_allow_private_upstream,
            upstream_count: cfg.upstreams.len(),
            providers: cfg
                .upstreams
                .iter()
                .filter(|u| u.enabled)
                .map(|u| format!("{}:{:?}", u.id, u.provider).to_ascii_lowercase())
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiEndpointKind {
    ChatCompletions,
    Embeddings,
}

fn ai_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(json!({
            "error": {
                "code": code,
                "message": message.into(),
            }
        })),
    )
        .into_response()
}

fn build_anthropic_messages_payload(openai_body: &Value, model: &str, stream: bool) -> Value {
    let mut system_parts: Vec<String> = Vec::new();
    let mut messages: Vec<Value> = Vec::new();
    if let Some(arr) = openai_body.get("messages").and_then(Value::as_array) {
        for msg in arr {
            let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
            let content_txt = match msg.get("content") {
                Some(Value::String(s)) => s.clone(),
                Some(other) => other.to_string(),
                None => String::new(),
            };
            if role == "system" {
                if !content_txt.is_empty() {
                    system_parts.push(content_txt);
                }
            } else {
                let mapped_role = if role == "assistant" {
                    "assistant"
                } else {
                    "user"
                };
                messages.push(json!({
                    "role": mapped_role,
                    "content": content_txt,
                }));
            }
        }
    }
    let max_tokens = openai_body
        .get("max_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(1024);
    let mut out = json!({
        "model": model,
        "max_tokens": max_tokens,
        "messages": messages,
        "stream": stream,
    });
    if !system_parts.is_empty() {
        out["system"] = Value::String(system_parts.join("\n\n"));
    }
    if let Some(temp) = openai_body.get("temperature").and_then(Value::as_f64) {
        out["temperature"] = json!(temp);
    }
    out
}

fn normalize_anthropic_json_to_openai(anth: &Value, fallback_model: &str, req_id: &str) -> Value {
    let text = anth
        .get("content")
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .map(|b| b.get("text").and_then(Value::as_str).unwrap_or(""))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    let prompt_tokens = anth
        .pointer("/usage/input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let completion_tokens = anth
        .pointer("/usage/output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let model = anth
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(fallback_model);
    let id = anth.get("id").and_then(Value::as_str).unwrap_or(req_id);
    json!({
        "id": id,
        "object": "chat.completion",
        "model": model,
        "choices": [{
            "index": 0,
            "message": {
                "role": "assistant",
                "content": text,
            },
            "finish_reason": "stop",
        }],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        }
    })
}

/// Converts a single Anthropic SSE `data: {...}` line into an OpenAI `chat.completion.chunk` SSE frame.
fn convert_anthropic_sse_line_to_openai(line: &str, model: &str, req_id: &str) -> Option<String> {
    let raw = line.trim().strip_prefix("data:")?.trim();
    if raw.is_empty() || raw == "[DONE]" {
        return None;
    }
    let val: Value = serde_json::from_str(raw).ok()?;
    match val.get("type").and_then(Value::as_str) {
        Some("content_block_delta") => {
            let text = val.pointer("/delta/text").and_then(Value::as_str)?;
            let chunk = json!({
                "id": req_id,
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{
                    "index": 0,
                    "delta": { "content": text },
                    "finish_reason": Value::Null,
                }]
            });
            Some(format!("data: {chunk}\n\n"))
        }
        Some("message_stop") => {
            let final_chunk = json!({
                "id": req_id,
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{
                    "index": 0,
                    "delta": {},
                    "finish_reason": "stop",
                }]
            });
            Some(format!("data: {final_chunk}\n\ndata: [DONE]\n\n"))
        }
        _ => None,
    }
}

fn attach_ai_headers(headers: &mut HeaderMap, provider_id: &str, request_id: &str, sse: bool) {
    if let Ok(v) = HeaderValue::from_str(provider_id) {
        headers.insert("x-supacloud-ai-provider", v);
    }
    if let Ok(v) = HeaderValue::from_str(request_id) {
        headers.insert("x-supacloud-ai-request-id", v);
    }
    if sse {
        headers.insert(
            axum::http::header::CONTENT_TYPE,
            HeaderValue::from_static("text/event-stream; charset=utf-8"),
        );
        headers.insert(
            axum::http::header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache, no-transform"),
        );
    }
}

pub async fn dispatch_ai_gateway_request(
    state: &DataGatewayState,
    project_ref: &str,
    endpoint: AiEndpointKind,
    raw_body: Bytes,
) -> Response {
    let Some(cfg) = state.ai_gateway.get_config(project_ref) else {
        return ai_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "AI_GATEWAY_DISABLED",
            "AI Gateway is not configured or enabled for this project",
        );
    };
    if !cfg.enabled {
        return ai_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "AI_GATEWAY_DISABLED",
            "AI Gateway is disabled for this project",
        );
    }
    if !state
        .rate_limiter
        .check_rpm(&format!("ai:{project_ref}"), cfg.rate_limit_rpm)
    {
        let mut resp = ai_error(
            StatusCode::TOO_MANY_REQUESTS,
            "AI_GATEWAY_RATE_LIMITED",
            format!(
                "AI Gateway rate limit exceeded ({} req/min)",
                cfg.rate_limit_rpm
            ),
        );
        resp.headers_mut().insert(
            axum::http::header::RETRY_AFTER,
            HeaderValue::from_static("5"),
        );
        return resp;
    }

    let mut payload: Value = match serde_json::from_slice::<Value>(&raw_body) {
        Ok(v) if v.is_object() => v,
        _ => {
            return ai_error(
                StatusCode::BAD_REQUEST,
                "AI_GATEWAY_INVALID_PAYLOAD",
                "AI Gateway request body must be a JSON object",
            );
        }
    };

    let want_stream = endpoint == AiEndpointKind::ChatCompletions
        && payload
            .get("stream")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let allow_private = cfg.allow_private_upstream || state.ai_gateway.env_allow_private_upstream;

    let candidates: Vec<&AiUpstreamEntry> = cfg
        .upstreams
        .iter()
        .filter(|u| {
            u.enabled
                && !u.api_key.trim().is_empty()
                && !(endpoint == AiEndpointKind::Embeddings
                    && u.provider == AiProviderKind::Anthropic)
        })
        .collect();
    if candidates.is_empty() {
        return ai_error(
            StatusCode::BAD_GATEWAY,
            "AI_GATEWAY_NO_UPSTREAMS",
            "No eligible enabled AI upstream providers configured for this endpoint",
        );
    }

    let request_id = format!("aireq_{}", Uuid::new_v4().simple());
    let timeout = Duration::from_millis(cfg.request_timeout_ms);
    let mut last_error = "all upstream providers failed".to_owned();
    let mut last_status = StatusCode::BAD_GATEWAY;

    for upstream in candidates {
        let base_raw = upstream
            .base_url
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| upstream.provider.default_base_url())
            .trim_end_matches('/');
        if base_raw.is_empty() {
            last_error = format!("upstream '{}' is missing baseUrl", upstream.id);
            continue;
        }
        let target_url = match (endpoint, upstream.provider) {
            (AiEndpointKind::ChatCompletions, AiProviderKind::Anthropic) => {
                format!("{base_raw}/messages")
            }
            (AiEndpointKind::ChatCompletions, _) => format!("{base_raw}/chat/completions"),
            (AiEndpointKind::Embeddings, _) => format!("{base_raw}/embeddings"),
        };

        if let Err(ssrf_err) =
            resolve_and_validate_outbound_url(&target_url, allow_private, allow_private).await
        {
            return ai_error(
                StatusCode::FORBIDDEN,
                "AI_GATEWAY_SSRF_BLOCKED",
                format!("Upstream URL rejected by SSRF policy: {ssrf_err}"),
            );
        }

        let effective_model = payload
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .or_else(|| upstream.default_model.clone())
            .unwrap_or_else(|| "gpt-4o-mini".to_owned());

        let outbound_json = if upstream.provider == AiProviderKind::Anthropic {
            build_anthropic_messages_payload(&payload, &effective_model, want_stream)
        } else {
            payload["model"] = Value::String(effective_model.clone());
            payload.clone()
        };

        let mut req = state.http.post(&target_url).timeout(timeout);
        if upstream.provider == AiProviderKind::Anthropic {
            req = req
                .header("x-api-key", upstream.api_key.trim())
                .header("anthropic-version", "2023-06-01");
        } else {
            req = req.bearer_auth(upstream.api_key.trim());
        }

        let send_res = req.json(&outbound_json).send().await;
        let resp = match send_res {
            Ok(r) => r,
            Err(err) => {
                last_error = format!("upstream '{}' transport error: {err}", upstream.id);
                last_status = StatusCode::BAD_GATEWAY;
                continue;
            }
        };

        let code = resp.status().as_u16();
        if RETRYABLE_UPSTREAM_STATUSES.contains(&code) {
            last_error = format!("upstream '{}' returned HTTP {code}", upstream.id);
            last_status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY);
            continue;
        }
        if !resp.status().is_success() {
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY);
            let err_bytes = resp.bytes().await.unwrap_or_default();
            let mut out = Response::builder()
                .status(status)
                .header(axum::http::header::CONTENT_TYPE, "application/json")
                .body(Body::from(err_bytes))
                .unwrap_or_else(|_| status.into_response());
            attach_ai_headers(out.headers_mut(), &upstream.id, &request_id, false);
            return out;
        }

        metrics::counter!(
            "supacloud_ai_gateway_requests_total",
            "provider" => upstream.id.clone(),
            "stream" => want_stream.to_string()
        )
        .increment(1);

        if want_stream {
            if upstream.provider == AiProviderKind::Anthropic {
                let model_owned = effective_model.clone();
                let req_id_owned = request_id.clone();
                let mut carry = String::new();
                let translated = resp.bytes_stream().map(move |item| match item {
                    Ok(chunk) => {
                        carry.push_str(&String::from_utf8_lossy(&chunk));
                        let mut emitted = String::new();
                        while let Some(nl) = carry.find('\n') {
                            let line = carry[..nl].to_owned();
                            carry.drain(..=nl);
                            if let Some(frame) = convert_anthropic_sse_line_to_openai(
                                &line,
                                &model_owned,
                                &req_id_owned,
                            ) {
                                emitted.push_str(&frame);
                            }
                        }
                        Ok::<Bytes, std::io::Error>(Bytes::from(emitted))
                    }
                    Err(e) => Err(std::io::Error::other(e.to_string())),
                });
                let mut out = Response::builder()
                    .status(StatusCode::OK)
                    .body(Body::from_stream(translated))
                    .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
                attach_ai_headers(out.headers_mut(), &upstream.id, &request_id, true);
                return out;
            }

            let passthrough = resp
                .bytes_stream()
                .map(|item| item.map_err(|e| std::io::Error::other(e.to_string())));
            let mut out = Response::builder()
                .status(StatusCode::OK)
                .body(Body::from_stream(passthrough))
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
            attach_ai_headers(out.headers_mut(), &upstream.id, &request_id, true);
            return out;
        }

        let body_bytes = match resp.bytes().await {
            Ok(b) => b,
            Err(err) => {
                last_error = format!("upstream '{}' body read error: {err}", upstream.id);
                continue;
            }
        };

        if upstream.provider == AiProviderKind::Anthropic {
            let Ok(anth_val) = serde_json::from_slice::<Value>(&body_bytes) else {
                last_error = format!("upstream '{}' invalid JSON body", upstream.id);
                continue;
            };
            let normalized =
                normalize_anthropic_json_to_openai(&anth_val, &effective_model, &request_id);
            let mut out = (StatusCode::OK, Json(normalized)).into_response();
            attach_ai_headers(out.headers_mut(), &upstream.id, &request_id, false);
            return out;
        }

        let mut out = Response::builder()
            .status(StatusCode::OK)
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(Body::from(body_bytes))
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
        attach_ai_headers(out.headers_mut(), &upstream.id, &request_id, false);
        return out;
    }

    ai_error(last_status, "AI_GATEWAY_UPSTREAM_FAILED", last_error)
}
