//! Compatibility facade bridging `supacloud-data-gateway` to the dedicated
//! `supacloud-ai-gateway` crate (persistent snapshots, Virtual Keys, TPM/RPM/budget
//! guards, failure-class circuit breakers, multimodal/tool/reasoning protocol
//! translation, zero-buffering SSE usage extraction, and Bun governance hooks).

use crate::server::DataGatewayState;
use axum::response::Response;
use bytes::Bytes;

pub use supacloud_ai_gateway::{
    build_ai_http_client, hash_virtual_key, AiConfigError, AiDispatchContext, AiEndpointKind,
    AiGatewayEngine, AiGatewayRegistry, AiHookConfig, AiModelRouteRule, AiPostResponseHookInput,
    AiPreRequestDecision, AiPreRequestHookInput, AiProviderKind, AiShadowReport, AiUpstreamEntry,
    AiUsageEvent, AiVirtualKeyConfig, CircuitBreakerRegistry, FailureClass, ProjectAiGatewayConfig,
    RedactedProjectAiGatewayConfig, ResolvedVirtualKey, TpmLimiter, UpstreamHealthSnapshot,
    UsageEventHub,
};

pub async fn dispatch_ai_gateway_request(
    state: &DataGatewayState,
    project_ref: &str,
    endpoint: AiEndpointKind,
    raw_body: Bytes,
) -> Response {
    dispatch_ai_gateway_request_with_vk(state, project_ref, None, endpoint, raw_body).await
}

pub async fn dispatch_ai_gateway_request_with_vk(
    state: &DataGatewayState,
    project_ref: &str,
    virtual_key: Option<AiVirtualKeyConfig>,
    endpoint: AiEndpointKind,
    raw_body: Bytes,
) -> Response {
    supacloud_ai_gateway::dispatch_ai_request(AiDispatchContext {
        engine: &state.ai_engine,
        rate_limiter: state.rate_limiter.as_ref(),
        http: &state.ai_engine.http,
        project_ref,
        virtual_key,
        endpoint,
        raw_body,
    })
    .await
}
