# supacloud-ai-gateway (`crates/ai-gateway`)

Pure-Rust multi-tenant AI Gateway data-plane library powering LLM, reasoning, multimodal, and embedding routing inside `supacloud-data-gateway`.

## Responsibilities & Invariants

- Lock-free multi-tenant Virtual Key snapshot validation, weighted upstream provider pools, failure-class circuit breakers (`circuit.rs`), and pre-dispatch RPM/TPM/budget admission guards.
- Protocol translation across OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, Gemini, and MCP tool calls (`protocol.rs`, `mcp.rs`) with zero-buffering SSE token/cost extraction (`usage.rs`, `batch_sink.rs`).
- Supports declarative Rust-to-Bun pre-request / post-response governance hooks and asynchronous shadow mirroring (`hooks.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-ai-gateway`
- **Targets**: Library (`supacloud_ai_gateway`)
- **Internal Workspace Dependencies**: `supacloud-runtime-core`
- **Source Modules**: `src/adapters.rs`, `src/batch_sink.rs`, `src/circuit.rs`, `src/config.rs`, `src/declarative.rs`, `src/dispatch.rs`, `src/hooks.rs`, `src/lib.rs`, `src/mcp.rs`, `src/ports.rs`, `src/protocol.rs`, `src/usage.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-ai-gateway --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-ai-gateway --locked
```

## Related Specifications

[Multi-Tenant Control & Data Plane Architecture](../../docs/architecture-multi-tenant.md) · [Rust Workspace Inventory](../README.md)
