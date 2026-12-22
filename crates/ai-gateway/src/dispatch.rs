use crate::circuit::{
    classify_upstream_failure, select_route_candidates, CircuitBreakerRegistry, TpmLimiter,
};
use crate::config::{AiGatewayRegistry, AiProviderKind, AiUpstreamEntry, AiVirtualKeyConfig};
use crate::hooks::{
    invoke_pre_request_hook, spawn_post_response_hook, spawn_shadow_report,
    AiPostResponseHookInput, AiPreRequestDecision, AiPreRequestHookInput, AiShadowReport,
};
use crate::protocol::{
    build_anthropic_messages_payload, normalize_anthropic_json_to_openai,
    synthesize_models_response, AiEndpointKind, AnthropicSseTranslator,
};
use crate::usage::{
    extract_usage_from_json, now_epoch_ms, AiUsageEvent, SseTapMetadata, SseUsageTapStream,
    UsageEventHub,
};
use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use supacloud_runtime_core::rate_limit::TenantGcraRateLimiter;
use supacloud_runtime_core::ssrf::resolve_and_validate_outbound_url;
use uuid::Uuid;

pub struct AiGatewayEngine {
    pub registry: Arc<AiGatewayRegistry>,
    pub circuits: Arc<CircuitBreakerRegistry>,
    pub tpm: Arc<TpmLimiter>,
    pub usage_hub: Arc<UsageEventHub>,
}

impl Default for AiGatewayEngine {
    fn default() -> Self {
        Self {
            registry: Arc::new(AiGatewayRegistry::default()),
            circuits: Arc::new(CircuitBreakerRegistry::default()),
            tpm: Arc::new(TpmLimiter::default()),
            usage_hub: Arc::new(UsageEventHub::new(512)),
        }
    }
}

impl AiGatewayEngine {
    pub fn from_env_with_state_dir(state_dir: Option<PathBuf>, http: reqwest::Client) -> Self {
        let registry = match state_dir {
            Some(dir) => Arc::new(AiGatewayRegistry::with_persist_dir(dir)),
            None => Arc::new(AiGatewayRegistry::from_env()),
        };
        Self {
            registry,
            circuits: Arc::new(CircuitBreakerRegistry::default()),
            tpm: Arc::new(TpmLimiter::default()),
            usage_hub: UsageEventHub::with_webhook_flusher(1024, http),
        }
    }
}

pub struct AiDispatchContext<'a> {
    pub engine: &'a AiGatewayEngine,
    pub rate_limiter: &'a TenantGcraRateLimiter,
    pub http: &'a reqwest::Client,
    pub project_ref: &'a str,
    pub virtual_key: Option<AiVirtualKeyConfig>,
    pub endpoint: AiEndpointKind,
    pub raw_body: Bytes,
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

fn estimate_prompt_tokens(raw_len: usize) -> u64 {
    ((raw_len as u64) / 4).max(1)
}

fn should_sample_shadow(request_id: &str, sample_rate: f64) -> bool {
    if sample_rate <= 0.0 {
        return false;
    }
    if sample_rate >= 1.0 {
        return true;
    }
    let last_byte = request_id.as_bytes().last().copied().unwrap_or(0);
    (f64::from(last_byte) / 255.0) <= sample_rate
}

fn build_upstream_request(
    http: &reqwest::Client,
    upstream: &AiUpstreamEntry,
    target_url: &str,
    timeout: Duration,
    outbound_json: &Value,
) -> reqwest::RequestBuilder {
    let mut req = http.post(target_url).timeout(timeout);
    match upstream.provider {
        AiProviderKind::Anthropic => {
            req = req
                .header("x-api-key", upstream.api_key.trim())
                .header("anthropic-version", "2023-06-01");
        }
        AiProviderKind::Azure => {
            req = req.header("api-key", upstream.api_key.trim());
        }
        _ => {
            req = req.bearer_auth(upstream.api_key.trim());
        }
    }
    for (k, v) in &upstream.extra_headers {
        req = req.header(k.as_str(), v.as_str());
    }
    req.json(outbound_json)
}

pub async fn dispatch_ai_request(ctx: AiDispatchContext<'_>) -> Response {
    let started = Instant::now();
    let Some(cfg) = ctx.engine.registry.get_config(ctx.project_ref) else {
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

    // Virtual Key budget check
    if let Some(ref vk) = ctx.virtual_key {
        if vk.is_budget_exceeded() {
            return ai_error(
                StatusCode::PAYMENT_REQUIRED,
                "AI_GATEWAY_BUDGET_EXCEEDED",
                format!("Virtual key '{}' has exhausted its budget limit", vk.id),
            );
        }
    }

    // RPM limit (virtual key override or project default)
    let (rpm_key, rpm_limit) = if let Some(ref vk) = ctx.virtual_key {
        (
            format!("ai:{}:vk:{}", ctx.project_ref, vk.id),
            vk.rate_limit_rpm.unwrap_or(cfg.rate_limit_rpm),
        )
    } else {
        (format!("ai:{}", ctx.project_ref), cfg.rate_limit_rpm)
    };
    if !ctx.rate_limiter.check_rpm(&rpm_key, rpm_limit) {
        let mut resp = ai_error(
            StatusCode::TOO_MANY_REQUESTS,
            "AI_GATEWAY_RATE_LIMITED",
            format!("AI Gateway rate limit exceeded ({rpm_limit} req/min)"),
        );
        resp.headers_mut().insert(
            axum::http::header::RETRY_AFTER,
            HeaderValue::from_static("5"),
        );
        return resp;
    }

    // Models endpoint returns synthesized model catalog immediately
    if ctx.endpoint == AiEndpointKind::Models {
        return (StatusCode::OK, Json(synthesize_models_response(&cfg))).into_response();
    }

    let mut payload: Value = match serde_json::from_slice::<Value>(&ctx.raw_body) {
        Ok(v) if v.is_object() => v,
        _ => {
            return ai_error(
                StatusCode::BAD_REQUEST,
                "AI_GATEWAY_INVALID_PAYLOAD",
                "AI Gateway request body must be a JSON object",
            );
        }
    };

    let mut requested_model = payload
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();

    if let Some(ref vk) = ctx.virtual_key {
        if !vk.allows_model(&requested_model) {
            return ai_error(
                StatusCode::FORBIDDEN,
                "AI_GATEWAY_MODEL_NOT_ALLOWED",
                format!(
                    "Virtual key '{}' is not permitted to access model '{}'",
                    vk.id, requested_model
                ),
            );
        }
    }

    // TPM limit check & pre-reservation
    let estimated_tokens = estimate_prompt_tokens(ctx.raw_body.len());
    let (tpm_key, tpm_limit) = if let Some(ref vk) = ctx.virtual_key {
        (
            format!("tpm:{}:vk:{}", ctx.project_ref, vk.id),
            vk.rate_limit_tpm.or(cfg.rate_limit_tpm),
        )
    } else {
        (format!("tpm:{}", ctx.project_ref), cfg.rate_limit_tpm)
    };
    if let Some(limit) = tpm_limit {
        if !ctx
            .engine
            .tpm
            .check_and_reserve(&tpm_key, estimated_tokens, limit)
        {
            let mut resp = ai_error(
                StatusCode::TOO_MANY_REQUESTS,
                "AI_GATEWAY_TPM_LIMITED",
                format!("AI Gateway token rate limit exceeded ({limit} tokens/min)"),
            );
            resp.headers_mut().insert(
                axum::http::header::RETRY_AFTER,
                HeaderValue::from_static("10"),
            );
            return resp;
        }
    }

    let request_id = format!("aireq_{}", Uuid::new_v4().simple());
    let want_stream = matches!(
        ctx.endpoint,
        AiEndpointKind::ChatCompletions | AiEndpointKind::Responses | AiEndpointKind::Messages
    ) && payload
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    // Optional Rust -> Bun pre_request governance hook (zero-hop skipped when disabled)
    let mut override_upstream_id: Option<String> = None;
    let hooks_active =
        cfg.hooks.enabled && ctx.virtual_key.as_ref().is_none_or(|vk| vk.hooks_enabled);
    if hooks_active {
        let hook_input = AiPreRequestHookInput {
            request_id: request_id.clone(),
            project_ref: ctx.project_ref.to_owned(),
            virtual_key_id: ctx.virtual_key.as_ref().map(|k| k.id.clone()),
            endpoint: ctx.endpoint.as_str().to_owned(),
            model: requested_model.clone(),
            stream: want_stream,
            payload: payload.clone(),
        };
        match invoke_pre_request_hook(ctx.http, &cfg.hooks, &hook_input).await {
            Ok(AiPreRequestDecision::Allow) => {}
            Ok(AiPreRequestDecision::Deny {
                status,
                code,
                message,
            }) => {
                let st = StatusCode::from_u16(status).unwrap_or(StatusCode::FORBIDDEN);
                return ai_error(st, &code, message);
            }
            Ok(AiPreRequestDecision::Mutate {
                payload: new_payload,
                override_model,
                override_upstream_id: up_id,
            }) => {
                if let Some(p) = new_payload {
                    payload = p;
                }
                if let Some(m) = override_model {
                    requested_model = m;
                }
                override_upstream_id = up_id;
            }
            Err(err) => {
                return ai_error(StatusCode::BAD_GATEWAY, "AI_GATEWAY_HOOK_FAILED", err);
            }
        }
    }

    let allow_private =
        cfg.allow_private_upstream || ctx.engine.registry.env_allow_private_upstream();
    let selection = select_route_candidates(
        &cfg,
        ctx.project_ref,
        &requested_model,
        ctx.endpoint == AiEndpointKind::Embeddings,
        &ctx.engine.circuits,
    );

    let mut candidates = selection.ordered_upstreams;
    if let Some(ref forced_id) = override_upstream_id {
        if let Some(pos) = candidates.iter().position(|u| u.id == *forced_id) {
            let chosen = candidates.remove(pos);
            candidates.insert(0, chosen);
        }
    }

    if candidates.is_empty() {
        return ai_error(
            StatusCode::BAD_GATEWAY,
            "AI_GATEWAY_NO_UPSTREAMS",
            "No eligible enabled AI upstream providers configured for this endpoint",
        );
    }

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
        let target_url = format!(
            "{base_raw}{}",
            ctx.endpoint.upstream_path(upstream.provider)
        );

        if let Err(ssrf_err) =
            resolve_and_validate_outbound_url(&target_url, allow_private, allow_private).await
        {
            return ai_error(
                StatusCode::FORBIDDEN,
                "AI_GATEWAY_SSRF_BLOCKED",
                format!("Upstream URL rejected by SSRF policy: {ssrf_err}"),
            );
        }

        let effective_model = selection
            .rewrite_model
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                if !requested_model.is_empty() {
                    Some(requested_model.clone())
                } else {
                    None
                }
            })
            .or_else(|| upstream.default_model.clone())
            .unwrap_or_else(|| "gpt-4o-mini".to_owned());

        let translate_anthropic = upstream.provider == AiProviderKind::Anthropic
            && ctx.endpoint == AiEndpointKind::ChatCompletions;

        let outbound_json = if translate_anthropic {
            build_anthropic_messages_payload(&payload, &effective_model, want_stream)
        } else {
            let mut cloned = payload.clone();
            cloned["model"] = Value::String(effective_model.clone());
            // Auto-inject stream_options.include_usage for OpenAI-compatible SSE usage accounting
            if want_stream
                && ctx.endpoint == AiEndpointKind::ChatCompletions
                && cloned.get("stream_options").is_none()
            {
                cloned["stream_options"] = json!({ "include_usage": true });
            }
            cloned
        };

        let timeout = Duration::from_millis(upstream.timeout_ms.unwrap_or(cfg.request_timeout_ms));
        let send_res =
            build_upstream_request(ctx.http, upstream, &target_url, timeout, &outbound_json)
                .send()
                .await;

        let resp = match send_res {
            Ok(r) => r,
            Err(err) => {
                ctx.engine.circuits.record_failure(
                    ctx.project_ref,
                    &upstream.id,
                    crate::circuit::FailureClass::UpstreamTransient,
                    cfg.circuit_breaker_cooldown_ms,
                );
                last_error = format!("upstream '{}' transport error: {err}", upstream.id);
                last_status = StatusCode::BAD_GATEWAY;
                continue;
            }
        };

        let code = resp.status().as_u16();
        if !resp.status().is_success() {
            let err_bytes = resp.bytes().await.unwrap_or_default();
            let snippet = String::from_utf8_lossy(&err_bytes[..err_bytes.len().min(512)]);
            let class = classify_upstream_failure(code, &snippet);
            ctx.engine.circuits.record_failure(
                ctx.project_ref,
                &upstream.id,
                class,
                cfg.circuit_breaker_cooldown_ms,
            );
            if class.should_failover() {
                last_error = format!("upstream '{}' returned HTTP {code}", upstream.id);
                last_status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY);
                continue;
            }
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut out = Response::builder()
                .status(status)
                .header(axum::http::header::CONTENT_TYPE, "application/json")
                .body(Body::from(err_bytes))
                .unwrap_or_else(|_| status.into_response());
            attach_ai_headers(out.headers_mut(), &upstream.id, &request_id, false);
            return out;
        }

        ctx.engine
            .circuits
            .record_success(ctx.project_ref, &upstream.id);

        metrics::counter!(
            "supacloud_ai_gateway_requests_total",
            "provider" => upstream.id.clone(),
            "stream" => want_stream.to_string()
        )
        .increment(1);

        // Optional async Shadow Mirror (never blocks primary response)
        if let Some(shadow_up) = selection.shadow_upstream {
            if shadow_up.id != upstream.id
                && should_sample_shadow(&request_id, selection.shadow_sample_rate)
            {
                let http_c = ctx.http.clone();
                let shadow_owned = shadow_up.clone();
                let primary_id = upstream.id.clone();
                let req_id_c = request_id.clone();
                let proj_c = ctx.project_ref.to_owned();
                let model_c = effective_model.clone();
                let payload_c = payload.clone();
                let endpoint_c = ctx.endpoint;
                let report_url = cfg.hooks.shadow_report_url.clone();
                let report_token = cfg.hooks.internal_token.clone();
                let primary_lat = started.elapsed().as_millis() as u64;
                tokio::spawn(async move {
                    let base = shadow_owned
                        .base_url
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| shadow_owned.provider.default_base_url())
                        .trim_end_matches('/');
                    if base.is_empty() {
                        return;
                    }
                    let url = format!("{base}{}", endpoint_c.upstream_path(shadow_owned.provider));
                    if resolve_and_validate_outbound_url(&url, allow_private, allow_private)
                        .await
                        .is_err()
                    {
                        return;
                    }
                    let shadow_body = if shadow_owned.provider == AiProviderKind::Anthropic
                        && endpoint_c == AiEndpointKind::ChatCompletions
                    {
                        build_anthropic_messages_payload(&payload_c, &model_c, false)
                    } else {
                        let mut p = payload_c;
                        p["model"] = Value::String(model_c.clone());
                        p["stream"] = Value::Bool(false);
                        p
                    };
                    let s_start = Instant::now();
                    let (shadow_status, err_msg) = match build_upstream_request(
                        &http_c,
                        &shadow_owned,
                        &url,
                        Duration::from_secs(30),
                        &shadow_body,
                    )
                    .send()
                    .await
                    {
                        Ok(r) => (r.status().as_u16(), None),
                        Err(e) => (502, Some(e.to_string())),
                    };
                    spawn_shadow_report(
                        http_c,
                        report_url,
                        report_token,
                        AiShadowReport {
                            request_id: req_id_c,
                            project_ref: proj_c,
                            primary_upstream_id: primary_id,
                            shadow_upstream_id: shadow_owned.id,
                            model: model_c,
                            primary_status: code,
                            shadow_status,
                            primary_latency_ms: primary_lat,
                            shadow_latency_ms: s_start.elapsed().as_millis() as u64,
                            error: err_msg,
                        },
                    );
                });
            }
        }

        let webhook_url = cfg.hooks.usage_webhook_url.clone();
        let webhook_token = cfg.hooks.internal_token.clone();

        if want_stream {
            let tap_meta = SseTapMetadata {
                request_id: request_id.clone(),
                project_ref: ctx.project_ref.to_owned(),
                virtual_key_id: ctx.virtual_key.as_ref().map(|k| k.id.clone()),
                provider_id: upstream.id.clone(),
                provider_kind: upstream.provider.as_str().to_owned(),
                endpoint: ctx.endpoint.as_str().to_owned(),
                model: effective_model.clone(),
                status: code,
                started,
                webhook_url,
                webhook_token,
                tpm_key: tpm_limit.map(|_| tpm_key.clone()),
                estimated_tokens,
            };

            if translate_anthropic {
                let mut translator =
                    AnthropicSseTranslator::new(effective_model.clone(), request_id.clone());
                let mut carry = String::new();
                let translated = resp.bytes_stream().map(move |item| match item {
                    Ok(chunk) => {
                        carry.push_str(&String::from_utf8_lossy(&chunk));
                        let mut emitted = String::new();
                        while let Some(nl) = carry.find('\n') {
                            let line = carry[..nl].to_owned();
                            carry.drain(..=nl);
                            if let Some(frame) = translator.process_line(&line) {
                                emitted.push_str(&frame);
                            }
                        }
                        Ok::<Bytes, std::io::Error>(Bytes::from(emitted))
                    }
                    Err(e) => Err(std::io::Error::other(e.to_string())),
                });
                let tapped = SseUsageTapStream::new(
                    translated,
                    tap_meta,
                    Arc::clone(&ctx.engine.usage_hub),
                    Arc::clone(&ctx.engine.tpm),
                );
                let mut out = Response::builder()
                    .status(StatusCode::OK)
                    .body(Body::from_stream(tapped))
                    .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
                attach_ai_headers(out.headers_mut(), &upstream.id, &request_id, true);
                return out;
            }

            let passthrough = resp
                .bytes_stream()
                .map(|item| item.map_err(|e| std::io::Error::other(e.to_string())));
            let tapped = SseUsageTapStream::new(
                passthrough,
                tap_meta,
                Arc::clone(&ctx.engine.usage_hub),
                Arc::clone(&ctx.engine.tpm),
            );
            let mut out = Response::builder()
                .status(StatusCode::OK)
                .body(Body::from_stream(tapped))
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

        let (final_resp, usage_val) = if translate_anthropic {
            let Ok(anth_val) = serde_json::from_slice::<Value>(&body_bytes) else {
                last_error = format!("upstream '{}' invalid JSON body", upstream.id);
                continue;
            };
            let normalized =
                normalize_anthropic_json_to_openai(&anth_val, &effective_model, &request_id);
            let usage = extract_usage_from_json(&normalized);
            let mut out = (StatusCode::OK, Json(normalized)).into_response();
            attach_ai_headers(out.headers_mut(), &upstream.id, &request_id, false);
            (out, usage)
        } else {
            let usage = serde_json::from_slice::<Value>(&body_bytes)
                .map(|v| extract_usage_from_json(&v))
                .unwrap_or_default();
            let mut out = Response::builder()
                .status(StatusCode::OK)
                .header(axum::http::header::CONTENT_TYPE, "application/json")
                .body(Body::from(body_bytes))
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
            attach_ai_headers(out.headers_mut(), &upstream.id, &request_id, false);
            (out, usage)
        };

        if tpm_limit.is_some() && usage_val.total_tokens > estimated_tokens {
            ctx.engine
                .tpm
                .record_actual(&tpm_key, usage_val.total_tokens - estimated_tokens);
        }

        let duration_ms = started.elapsed().as_millis() as u64;
        ctx.engine.usage_hub.record(
            AiUsageEvent {
                request_id: request_id.clone(),
                project_ref: ctx.project_ref.to_owned(),
                virtual_key_id: ctx.virtual_key.as_ref().map(|k| k.id.clone()),
                provider_id: upstream.id.clone(),
                provider_kind: upstream.provider.as_str().to_owned(),
                endpoint: ctx.endpoint.as_str().to_owned(),
                model: effective_model.clone(),
                prompt_tokens: usage_val.prompt_tokens,
                completion_tokens: usage_val.completion_tokens,
                cached_tokens: usage_val.cached_tokens,
                total_tokens: usage_val.total_tokens,
                ttft_ms: Some(duration_ms),
                duration_ms,
                status: code,
                stream: false,
                aborted: false,
                shadow: false,
                timestamp_ms: now_epoch_ms(),
            },
            webhook_url,
            webhook_token,
        );

        if hooks_active {
            spawn_post_response_hook(
                ctx.http.clone(),
                cfg.hooks.clone(),
                AiPostResponseHookInput {
                    request_id,
                    project_ref: ctx.project_ref.to_owned(),
                    virtual_key_id: ctx.virtual_key.as_ref().map(|k| k.id.clone()),
                    provider_id: upstream.id.clone(),
                    model: effective_model,
                    status: code,
                    duration_ms,
                    prompt_tokens: usage_val.prompt_tokens,
                    completion_tokens: usage_val.completion_tokens,
                    response_preview: None,
                },
            );
        }

        return final_resp;
    }

    ai_error(last_status, "AI_GATEWAY_UPSTREAM_FAILED", last_error)
}
