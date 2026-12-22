#![forbid(unsafe_code)]

//! Production Rust AI Gateway Data-Plane for SupaCloud.
//!
//! Splits hot-path inference proxying (Rust) from control-plane governance (Bun `@supacloud/host`):
//! - Declarative provider adapter registry & capability matrix (`adapters`)
//! - Hexagonal platform ports: `SecretResolver`, `RateLimitPort`, `UsageSink`, bounded async executors (`ports`)
//! - Persistent versioned project snapshots with at-rest secret encryption, rollback & SHA-256 Virtual Key collision protection (`config`)
//! - Failure-class error classification, weighted key pools, circuit breakers & bidirectional TPM reconciliation (`circuit`)
//! - OpenAI Chat/Responses, Anthropic Messages (tools/multimodal/thinking/cache), Gemini & Models (`protocol`)
//! - Zero-buffering SSE usage tap with idempotent deduplication & client-disconnect cancellation propagation (`usage`)
//! - Bounded Rust -> Bun governance hooks (`pre_request`/`post_response`) and async shadow mirroring (`hooks`)

pub mod adapters;
pub mod circuit;
pub mod config;
pub mod dispatch;
pub mod hooks;
pub mod ports;
pub mod protocol;
pub mod usage;

pub use adapters::{
    ProviderAdapterRegistry, ProviderAdapterSpec, ProviderAuthScheme, ProviderCapabilities,
    ProviderWireFormat,
};
pub use circuit::{CircuitBreakerRegistry, FailureClass, TpmLimiter, UpstreamHealthSnapshot};
pub use config::{
    hash_virtual_key, AiConfigError, AiGatewayRegistry, AiHookConfig, AiModelRouteRule,
    AiProviderKind, AiUpstreamEntry, AiVirtualKeyConfig, ProjectAiGatewayConfig,
    RedactedProjectAiGatewayConfig, ResolvedVirtualKey,
};
pub use dispatch::{build_ai_http_client, dispatch_ai_request, AiDispatchContext, AiGatewayEngine};
pub use hooks::{
    AiPostResponseHookInput, AiPreRequestDecision, AiPreRequestHookInput, AiShadowReport,
};
pub use ports::{
    BoundedAsyncExecutor, CompositeUsageSink, DefaultSecretResolver, OtelTracingUsageSink,
    RateLimitPort, SecretResolver, UsageSink,
};
pub use protocol::AiEndpointKind;
pub use usage::{AiUsageEvent, UsageEventHub};
