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

/// Synchronizes any tenant `ai_gateway_config` embedded inside a signed
/// control-plane `DataPlaneSnapshot` into `AiGatewayRegistry` monotonically.
pub fn sync_ai_gateway_from_snapshot(
    snapshot: &supacloud_contracts::DataPlaneSnapshot,
    registry: &AiGatewayRegistry,
) -> usize {
    let mut synced = 0usize;
    for (project_ref, tenant) in &snapshot.tenants {
        let Some(ref raw_cfg) = tenant.ai_gateway_config else {
            continue;
        };
        match serde_json::from_value::<ProjectAiGatewayConfig>(raw_cfg.clone()) {
            Ok(cfg) => match registry.sync_from_snapshot(project_ref, cfg) {
                Ok(true) => synced += 1,
                Ok(false) => {}
                Err(err) => {
                    tracing::warn!(
                        project_ref = %project_ref,
                        error = %err,
                        "failed to sync ai_gateway_config from control-plane snapshot"
                    );
                }
            },
            Err(err) => {
                tracing::warn!(
                    project_ref = %project_ref,
                    error = %err,
                    "invalid ai_gateway_config payload in control-plane snapshot"
                );
            }
        }
    }
    synced
}
