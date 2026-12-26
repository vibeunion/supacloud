# supacloud-studio-host (`crates/studio-host`)

Control-plane HTTP/WebSocket host (`:8080` / `:9090`) serving the SVAdmin Svelte 5 Web Console SPA, CLI OAuth/device login flows, OpenAPI 3.1 surface, `/ws/tasks` event bus, health probes, and plan-only remote Operations MCP.

## Responsibilities & Invariants

- Combines `supacloud-control-bff` REST APIs with ETag-cached Web Console static assets (`static_assets.rs`), session/CSRF guards (`studio_auth.rs`), VictoriaLogs/Grafana proxy mounts (`grafana_proxy.rs`), and RBAC-scoped Streamable HTTP MCP (`mcp_server.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-studio-host`
- **Targets**: Library (`supacloud_studio_host`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-control-bff`, `supacloud-meta-db`, `supacloud-runtime-core`
- **Source Modules**: `src/cli_auth_flows.rs`, `src/config.rs`, `src/grafana_proxy.rs`, `src/lib.rs`, `src/mcp_server.rs`, `src/observability.rs`, `src/openapi.rs`, `src/probes.rs`, `src/server.rs`, `src/static_assets.rs`, `src/studio_auth.rs`, `src/ws_bus.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-studio-host --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-studio-host --locked
```

## Related Specifications

[Multi-Tenant Architecture](../../docs/architecture-multi-tenant.md) · [Unified CLI & MCP Reference](../../docs/cli-guide.md) · [Rust Workspace Inventory](../README.md)
