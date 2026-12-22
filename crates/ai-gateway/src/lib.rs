#![forbid(unsafe_code)]

//! Production Rust AI Gateway Data-Plane for SupaCloud.
//!
//! Splits hot-path inference proxying (Rust) from control-plane governance (Bun `@supacloud/host`):
//! - Persistent versioned project snapshots & SHA-256 Virtual Key routing (`config`)
//! - Failure-class error classification, weighted key pools, circuit breakers & TPM guards (`circuit`)
//! - OpenAI Chat/Responses, Anthropic Messages (tools/multimodal/thinking/cache), Gemini & Models (`protocol`)
//! - Zero-buffering SSE usage tap with client-disconnect cancellation propagation (`usage`)
//! - Optional Rust -> Bun governance hooks (`pre_request`/`post_response`) and async shadow mirroring (`hooks`)

pub mod circuit;
pub mod config;
pub mod dispatch;
pub mod hooks;
pub mod protocol;
pub mod usage;

pub use circuit::{CircuitBreakerRegistry, FailureClass, TpmLimiter, UpstreamHealthSnapshot};
pub use config::{
    hash_virtual_key, AiGatewayRegistry, AiHookConfig, AiModelRouteRule, AiProviderKind,
    AiUpstreamEntry, AiVirtualKeyConfig, ProjectAiGatewayConfig, RedactedProjectAiGatewayConfig,
    ResolvedVirtualKey,
};
pub use dispatch::{dispatch_ai_request, AiDispatchContext, AiGatewayEngine};
pub use hooks::{
    AiPostResponseHookInput, AiPreRequestDecision, AiPreRequestHookInput, AiShadowReport,
};
pub use protocol::AiEndpointKind;
pub use usage::{AiUsageEvent, UsageEventHub};
