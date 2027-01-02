use crate::adapters::{ProviderAdapterRegistry, ProviderAdapterSpec, ProviderAuthScheme};
use crate::circuit::{
    classify_upstream_failure, select_route_candidates, CircuitBreakerRegistry, TpmLimiter,
};
use crate::config::{AiGatewayRegistry, AiUpstreamEntry, AiVirtualKeyConfig};
use crate::hooks::{
    invoke_pre_request_hook, spawn_post_response_hook, spawn_shadow_report,
    AiPostResponseHookInput, AiPreRequestDecision, AiPreRequestHookInput, AiShadowReport,
};
use crate::ports::{
    BoundedAsyncExecutor, CompositeUsageSink, OtelTracingUsageSink, RateLimitPort, UsageSink,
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
use supacloud_runtime_core::ssrf::resolve_and_validate_outbound_url;
use tokio::sync::Semaphore;
use uuid::Uuid;

const DEFAULT_MAX_INFLIGHT_REQUESTS: usize = 512;
const DEFAULT_MAX_CONCURRENT_HOOKS: usize = 64;
const DEFAULT_MAX_CONCURRENT_SHADOWS: usize = 32;

/// Security-sensitive and hop-by-hop headers that custom upstream `extra_headers`
/// are never allowed to override or inject.
pub fn is_forbidden_extra_header(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "host"
            | "authorization"
            | "x-api-key"
            | "api-key"
            | "content-length"
            | "transfer-encoding"
            | "connection"
            | "keep-alive"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "upgrade"
            | "x-supacloud-internal-auth"
            | "x-forwarded-for"
            | "x-forwarded-host"
            | "x-forwarded-proto"
    )
}

/// Builds a dedicated HTTP client for AI Gateway upstream and hook traffic with
/// redirects strictly disabled (`Policy::none()`) to prevent SSRF redirect-chain
/// bypasses, plus isolated connection pooling from PostgREST/Storage traffic.
pub fn build_ai_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(600))
        .pool_max_idle_per_host(64)
        .build()
        .expect("ai gateway http client")
}

pub struct AiGatewayEngine {
    pub registry: Arc<AiGatewayRegistry>,
    pub adapters: Arc<ProviderAdapterRegistry>,
    pub circuits: Arc<CircuitBreakerRegistry>,
    pub tpm: Arc<TpmLimiter>,
    pub usage_hub: Arc<UsageEventHub>,
    pub usage_sink: Arc<dyn UsageSink>,
    pub http: reqwest::Client,
    pub hook_executor: BoundedAsyncExecutor,
    pub shadow_executor: BoundedAsyncExecutor,
    pub inflight_semaphore: Arc<Semaphore>,
    cluster_gossip: parking_lot::RwLock<Option<Arc<crate::cluster_gossip::AiGatewayClusterGossip>>>,
    cluster_gossip_enabled: std::sync::atomic::AtomicBool,
}

impl Default for AiGatewayEngine {
    fn default() -> Self {
        let http = build_ai_http_client();
        let usage_hub = Arc::new(UsageEventHub::new(512));
        let usage_sink: Arc<dyn UsageSink> = Arc::clone(&usage_hub) as Arc<dyn UsageSink>;
        Self {
            registry: Arc::new(AiGatewayRegistry::default()),
            adapters: Arc::new(ProviderAdapterRegistry::with_builtins()),
            circuits: Arc::new(CircuitBreakerRegistry::default()),
            tpm: Arc::new(TpmLimiter::default()),
            usage_hub,
            usage_sink,
            http,
            hook_executor: BoundedAsyncExecutor::new(DEFAULT_MAX_CONCURRENT_HOOKS, "post_hook"),
            shadow_executor: BoundedAsyncExecutor::new(DEFAULT_MAX_CONCURRENT_SHADOWS, "shadow"),
            inflight_semaphore: Arc::new(Semaphore::new(DEFAULT_MAX_INFLIGHT_REQUESTS)),
            cluster_gossip: parking_lot::RwLock::new(None),
            cluster_gossip_enabled: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

impl AiGatewayEngine {
    pub fn from_env_with_state_dir(state_dir: Option<PathBuf>, http: reqwest::Client) -> Self {
        let registry = match state_dir {
            Some(dir) => Arc::new(AiGatewayRegistry::with_persist_dir(dir)),
            None => Arc::new(AiGatewayRegistry::from_env()),
        };
        Self::from_registry(registry, http)
    }

    pub fn from_env_with_state_dir_and_resolver(
        state_dir: Option<PathBuf>,
        http: reqwest::Client,
        secret_resolver: Arc<dyn crate::ports::SecretResolver>,
    ) -> Self {
        let registry = match state_dir {
            Some(dir) => Arc::new(AiGatewayRegistry::with_persist_dir_and_resolver(
                dir,
                secret_resolver,
            )),
            None => Arc::new(AiGatewayRegistry::from_env()),
        };
        Self::from_registry(registry, http)
    }

    fn from_registry(registry: Arc<AiGatewayRegistry>, http: reqwest::Client) -> Self {
        let max_inflight = std::env::var("AI_GATEWAY_MAX_INFLIGHT")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&n| n >= 1)
            .unwrap_or(DEFAULT_MAX_INFLIGHT_REQUESTS);
        let usage_hub = UsageEventHub::with_webhook_flusher(1024, http.clone());
        let usage_sink: Arc<dyn UsageSink> = Arc::clone(&usage_hub) as Arc<dyn UsageSink>;
        Self {
            registry,
            adapters: Arc::new(ProviderAdapterRegistry::with_builtins()),
            circuits: Arc::new(CircuitBreakerRegistry::default()),
            tpm: Arc::new(TpmLimiter::default()),
            usage_hub,
            usage_sink,
            http,
            hook_executor: BoundedAsyncExecutor::new(DEFAULT_MAX_CONCURRENT_HOOKS, "post_hook"),
            shadow_executor: BoundedAsyncExecutor::new(DEFAULT_MAX_CONCURRENT_SHADOWS, "shadow"),
            inflight_semaphore: Arc::new(Semaphore::new(max_inflight)),
            cluster_gossip: parking_lot::RwLock::new(None),
            cluster_gossip_enabled: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Attaches [`AiGatewayClusterGossip`] to an existing [`PeerMeshNode`] so TPM, RPM,
    /// and circuit-breaker trips converge across all `data-gateway` replicas.
    pub fn attach_cluster_mesh(
        &self,
        mesh: Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>,
    ) -> Arc<crate::cluster_gossip::AiGatewayClusterGossip> {
        let gossip =
            crate::cluster_gossip::AiGatewayClusterGossip::attach(mesh, &self.circuits, &self.tpm);
        *self.cluster_gossip.write() = Some(Arc::clone(&gossip));
        self.cluster_gossip_enabled
            .store(true, std::sync::atomic::Ordering::Release);
        gossip
    }

    pub fn cluster_gossip(&self) -> Option<Arc<crate::cluster_gossip::AiGatewayClusterGossip>> {
        self.cluster_gossip.read().clone()
    }

    pub fn check_cluster_rpm(&self, rpm_key: &str, limit_rpm: u32) -> bool {
        if !self
            .cluster_gossip_enabled
            .load(std::sync::atomic::Ordering::Acquire)
        {
            return true;
        }
        self.cluster_gossip
            .read()
            .as_ref()
            .is_none_or(|g| g.check_and_record_cluster_rpm(rpm_key, limit_rpm))
    }

    /// Replaces the default `UsageEventHub` sink with any platform
    /// [`UsageSink`] adapter (distributed billing ledger, OTLP exporter, etc.).
    pub fn with_usage_sink(mut self, sink: Arc<dyn UsageSink>) -> Self {
        self.usage_sink = sink;
        self
    }

    /// Fans usage events out to both the default `UsageEventHub` (ring buffer +
    /// webhook flusher) and the structured tracing/OTLP-friendly sink.
    pub fn with_observability_usage_sink(mut self) -> Self {
        let hub: Arc<dyn UsageSink> = Arc::clone(&self.usage_hub) as Arc<dyn UsageSink>;
        let tracing_sink: Arc<dyn UsageSink> = Arc::new(OtelTracingUsageSink);
        self.usage_sink = Arc::new(CompositeUsageSink::new(vec![hub, tracing_sink]));
        self
    }
}

pub struct AiDispatchContext<'a> {
    pub engine: &'a AiGatewayEngine,
    pub rate_limiter: &'a dyn RateLimitPort,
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
    adapter: &ProviderAdapterSpec,
    upstream: &AiUpstreamEntry,
    resolved_api_key: &str,
    target_url: &str,
    timeout: Duration,
    outbound_json: &Value,
) -> reqwest::RequestBuilder {
    let mut req = http.post(target_url).timeout(timeout);
    match &adapter.auth_scheme {
        ProviderAuthScheme::Bearer => {
            req = req.bearer_auth(resolved_api_key.trim());
        }
        ProviderAuthScheme::Header {
            name,
            static_headers,
        } => {
            req = req.header(name.as_str(), resolved_api_key.trim());
            for (hk, hv) in static_headers {
                req = req.header(hk.as_str(), hv.as_str());
            }
        }
    }
    for (k, v) in &upstream.extra_headers {
        if is_forbidden_extra_header(k) {
            continue;
        }
        req = req.header(k.as_str(), v.as_str());
    }
    req.json(outbound_json)
}

struct InflightGuard {
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl InflightGuard {
    fn acquire(sem: &Arc<Semaphore>) -> Option<Self> {
        let permit = Arc::clone(sem).try_acquire_owned().ok()?;
        metrics::gauge!("supacloud_ai_gateway_inflight_requests").increment(1.0);
        Some(Self { _permit: permit })
    }
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        metrics::gauge!("supacloud_ai_gateway_inflight_requests").decrement(1.0);
    }
}

pub async fn dispatch_ai_request(ctx: AiDispatchContext<'_>) -> Response {
    let Some(_inflight_guard) = InflightGuard::acquire(&ctx.engine.inflight_semaphore) else {
        let mut resp = ai_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "AI_GATEWAY_OVERLOADED",
            "AI Gateway concurrency limit reached; retry shortly",
        );
        resp.headers_mut().insert(
            axum::http::header::RETRY_AFTER,
            HeaderValue::from_static("2"),
        );
        return resp;
    };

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
    if !ctx.rate_limiter.check_rpm(&rpm_key, rpm_limit)
        || !ctx.engine.check_cluster_rpm(&rpm_key, rpm_limit)
    {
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

    let request_id = format!("aireq_{}", Uuid::new_v4().simple());

    // TPM limit check & tagged pre-reservation (bidirectionally reconciled after response)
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
        if !ctx.engine.tpm.check_and_reserve_tagged(
            &tpm_key,
            Some(&request_id),
            estimated_tokens,
            limit,
        ) {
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

    let refund_tpm = || {
        if tpm_limit.is_some() {
            ctx.engine.tpm.reconcile(&tpm_key, &request_id, 0);
        }
    };

    let want_stream = matches!(
        ctx.endpoint,
        AiEndpointKind::ChatCompletions | AiEndpointKind::Responses | AiEndpointKind::Messages
    ) && payload
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let resolved_hook_token = cfg
        .hooks
        .effective_token_source()
        .and_then(|src| {
            ctx.engine
                .registry
                .secret_resolver()
                .resolve(ctx.project_ref, src)
                .ok()
        })
        .filter(|s| !s.trim().is_empty());

    let allow_private =
        cfg.allow_private_upstream || ctx.engine.registry.env_allow_private_upstream();
    let mut effective_hooks = cfg.hooks.clone();
    effective_hooks.allow_private_hooks |= allow_private;

    // Optional Rust -> Bun pre_request governance hook (zero-hop skipped when disabled)
    let mut override_upstream_id: Option<String> = None;
    let hooks_active =
        effective_hooks.enabled && ctx.virtual_key.as_ref().is_none_or(|vk| vk.hooks_enabled);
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
        match invoke_pre_request_hook(
            ctx.http,
            &effective_hooks,
            resolved_hook_token.as_deref(),
            &hook_input,
        )
        .await
        {
            Ok(AiPreRequestDecision::Allow) => {}
            Ok(AiPreRequestDecision::Deny {
                status,
                code,
                message,
            }) => {
                refund_tpm();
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
                refund_tpm();
                return ai_error(StatusCode::BAD_GATEWAY, "AI_GATEWAY_HOOK_FAILED", err);
            }
        }
    }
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
        refund_tpm();
        return ai_error(
            StatusCode::BAD_GATEWAY,
            "AI_GATEWAY_NO_UPSTREAMS",
            "No eligible enabled AI upstream providers configured for this endpoint",
        );
    }

    let mut last_error = "all upstream providers failed".to_owned();
    let mut last_status = StatusCode::BAD_GATEWAY;

    for upstream in candidates {
        let adapter = ctx
            .engine
            .adapters
            .resolve_for(upstream.adapter_id.as_deref(), upstream.provider);
        if !adapter.supports_endpoint(ctx.endpoint) {
            last_error = format!(
                "upstream '{}' adapter '{}' does not support endpoint '{}'",
                upstream.id,
                adapter.id,
                ctx.endpoint.as_str()
            );
            continue;
        }

        let base_raw = upstream
            .base_url
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(adapter.default_base_url.as_str())
            .trim_end_matches('/');
        if base_raw.is_empty() {
            last_error = format!("upstream '{}' is missing baseUrl", upstream.id);
            continue;
        }
        let target_url = format!("{base_raw}{}", adapter.endpoint_path(ctx.endpoint));

        if let Err(ssrf_err) =
            resolve_and_validate_outbound_url(&target_url, allow_private, allow_private).await
        {
            refund_tpm();
            return ai_error(
                StatusCode::FORBIDDEN,
                "AI_GATEWAY_SSRF_BLOCKED",
                format!("Upstream URL rejected by SSRF policy: {ssrf_err}"),
            );
        }

        let resolved_api_key = match ctx
            .engine
            .registry
            .secret_resolver()
            .resolve(ctx.project_ref, upstream.effective_secret_source())
        {
            Ok(k) => k,
            Err(err) => {
                last_error = format!("upstream '{}' secret resolution failed: {err}", upstream.id);
                last_status = StatusCode::BAD_GATEWAY;
                continue;
            }
        };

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

        let translate_anthropic = adapter.requires_anthropic_translation(ctx.endpoint);

        let outbound_json = if translate_anthropic {
            build_anthropic_messages_payload(&payload, &effective_model, want_stream)
        } else {
            let mut cloned = payload.clone();
            cloned["model"] = Value::String(effective_model.clone());
            // Auto-inject stream_options.include_usage when supported by the adapter
            if want_stream
                && adapter.capabilities.inject_stream_include_usage
                && ctx.endpoint == AiEndpointKind::ChatCompletions
                && cloned.get("stream_options").is_none()
            {
                cloned["stream_options"] = json!({ "include_usage": true });
            }
            cloned
        };

        let timeout = Duration::from_millis(upstream.timeout_ms.unwrap_or(cfg.request_timeout_ms));
        let send_res = build_upstream_request(
            ctx.http,
            &adapter,
            upstream,
            &resolved_api_key,
            &target_url,
            timeout,
            &outbound_json,
        )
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
            refund_tpm();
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

        // Optional bounded async Shadow Mirror (never blocks primary response)
        if let Some(shadow_up) = selection.shadow_upstream {
            if shadow_up.id != upstream.id
                && should_sample_shadow(&request_id, selection.shadow_sample_rate)
            {
                let http_c = ctx.http.clone();
                let shadow_owned = shadow_up.clone();
                let shadow_adapter = ctx
                    .engine
                    .adapters
                    .resolve_for(shadow_owned.adapter_id.as_deref(), shadow_owned.provider);
                let shadow_key = ctx
                    .engine
                    .registry
                    .secret_resolver()
                    .resolve(ctx.project_ref, shadow_owned.effective_secret_source())
                    .unwrap_or_default();
                let primary_id = upstream.id.clone();
                let req_id_c = request_id.clone();
                let proj_c = ctx.project_ref.to_owned();
                let model_c = effective_model.clone();
                let payload_c = payload.clone();
                let endpoint_c = ctx.endpoint;
                let report_url = cfg.hooks.shadow_report_url.clone();
                let report_token = resolved_hook_token.clone();
                let hook_exec = ctx.engine.hook_executor.clone();
                let primary_lat = started.elapsed().as_millis() as u64;
                ctx.engine.shadow_executor.try_spawn(async move {
                    let base = shadow_owned
                        .base_url
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(shadow_adapter.default_base_url.as_str())
                        .trim_end_matches('/');
                    if base.is_empty() {
                        return;
                    }
                    let url = format!("{base}{}", shadow_adapter.endpoint_path(endpoint_c));
                    if resolve_and_validate_outbound_url(&url, allow_private, allow_private)
                        .await
                        .is_err()
                    {
                        return;
                    }
                    let shadow_body = if shadow_adapter.requires_anthropic_translation(endpoint_c) {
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
                        &shadow_adapter,
                        &shadow_owned,
                        &shadow_key,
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
                        &hook_exec,
                        http_c,
                        report_url,
                        report_token,
                        allow_private,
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
        let webhook_token = resolved_hook_token.clone();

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
                    Arc::clone(&ctx.engine.usage_sink),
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
                Arc::clone(&ctx.engine.usage_sink),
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

        if tpm_limit.is_some() {
            let actual_total = usage_val.total_tokens.max(
                usage_val
                    .prompt_tokens
                    .saturating_add(usage_val.completion_tokens),
            );
            ctx.engine
                .tpm
                .reconcile(&tpm_key, &request_id, actual_total);
        }

        let duration_ms = started.elapsed().as_millis() as u64;
        ctx.engine.usage_sink.record_usage(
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
                &ctx.engine.hook_executor,
                ctx.http.clone(),
                effective_hooks,
                resolved_hook_token,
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

    refund_tpm();
    ai_error(last_status, "AI_GATEWAY_UPSTREAM_FAILED", last_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AiProviderKind, ProjectAiGatewayConfig};
    use axum::routing::post;
    use axum::Router;
    use parking_lot::Mutex;

    #[test]
    fn forbidden_extra_headers_are_blocked() {
        assert!(is_forbidden_extra_header("Host"));
        assert!(is_forbidden_extra_header("Authorization"));
        assert!(is_forbidden_extra_header("x-api-key"));
        assert!(is_forbidden_extra_header("x-supacloud-internal-auth"));
        assert!(is_forbidden_extra_header("Transfer-Encoding"));
        assert!(!is_forbidden_extra_header("x-title"));
        assert!(!is_forbidden_extra_header("http-referer"));
    }

    struct RecordingRateLimitPort {
        calls: Mutex<Vec<(String, u32)>>,
        allow: bool,
    }

    impl RateLimitPort for RecordingRateLimitPort {
        fn check_rpm(&self, key: &str, limit_rpm: u32) -> bool {
            self.calls.lock().push((key.to_owned(), limit_rpm));
            self.allow
        }
    }

    struct RecordingUsageSink {
        events: Mutex<Vec<AiUsageEvent>>,
    }

    impl UsageSink for RecordingUsageSink {
        fn record_usage(
            &self,
            event: AiUsageEvent,
            _webhook_url: Option<String>,
            _webhook_token: Option<String>,
        ) {
            self.events.lock().push(event);
        }
    }

    fn enabled_project_config(
        base_url: Option<String>,
        rate_limit_rpm: u32,
    ) -> ProjectAiGatewayConfig {
        let mut cfg = ProjectAiGatewayConfig {
            enabled: true,
            rate_limit_rpm,
            allow_private_upstream: true,
            ..ProjectAiGatewayConfig::default()
        };
        if let Some(base_url) = base_url {
            cfg.upstreams.push(AiUpstreamEntry {
                id: "up_test".to_owned(),
                provider: AiProviderKind::Openai,
                base_url: Some(base_url),
                api_key: "sk-test-only".to_owned(),
                enabled: true,
                ..AiUpstreamEntry::default()
            });
        }
        cfg
    }

    #[tokio::test]
    async fn custom_rate_limit_port_controls_dispatch_admission() {
        let engine = AiGatewayEngine::default();
        engine
            .registry
            .upsert_config("proj_rl", enabled_project_config(None, 7))
            .expect("upsert config");
        let limiter = RecordingRateLimitPort {
            calls: Mutex::new(Vec::new()),
            allow: false,
        };
        let resp = dispatch_ai_request(AiDispatchContext {
            engine: &engine,
            rate_limiter: &limiter,
            http: &engine.http,
            project_ref: "proj_rl",
            virtual_key: None,
            endpoint: AiEndpointKind::ChatCompletions,
            raw_body: Bytes::from_static(br#"{"model":"gpt-4o-mini"}"#),
        })
        .await;
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        let calls = limiter.calls.lock();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "ai:proj_rl");
        assert_eq!(calls[0].1, 7);
    }

    #[tokio::test]
    async fn custom_usage_sink_receives_dispatched_usage_events() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock upstream");
        let addr = listener.local_addr().expect("local addr");
        let upstream = tokio::spawn(async move {
            let app = Router::new().route(
                "/v1/chat/completions",
                post(|| async {
                    Json(json!({
                        "id": "chatcmpl_mock",
                        "object": "chat.completion",
                        "usage": {
                            "prompt_tokens": 11,
                            "completion_tokens": 7,
                            "total_tokens": 18
                        }
                    }))
                }),
            );
            let _ = axum::serve(listener, app).await;
        });

        let collector = Arc::new(RecordingUsageSink {
            events: Mutex::new(Vec::new()),
        });
        let engine = AiGatewayEngine::default()
            .with_usage_sink(Arc::clone(&collector) as Arc<dyn UsageSink>);
        engine
            .registry
            .upsert_config(
                "proj_usage",
                enabled_project_config(Some(format!("http://{addr}/v1")), 60),
            )
            .expect("upsert config");
        let limiter = RecordingRateLimitPort {
            calls: Mutex::new(Vec::new()),
            allow: true,
        };
        let resp = dispatch_ai_request(AiDispatchContext {
            engine: &engine,
            rate_limiter: &limiter,
            http: &engine.http,
            project_ref: "proj_usage",
            virtual_key: None,
            endpoint: AiEndpointKind::ChatCompletions,
            raw_body: Bytes::from_static(br#"{"model":"gpt-4o-mini"}"#),
        })
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let events = collector.events.lock();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].project_ref, "proj_usage");
        assert_eq!(events[0].prompt_tokens, 11);
        assert_eq!(events[0].completion_tokens, 7);
        assert_eq!(events[0].total_tokens, 18);
        assert_eq!(events[0].provider_id, "up_test");
        upstream.abort();
    }
}
