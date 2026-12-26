# supacloud-data-gateway (`crates/data-gateway`)

Zero-Control-Plane-Outage Rust data-plane gateway (`127.0.0.1:9112`) serving Functions ingress, Storage/TUS/vectors, consolidated `pgredis` cache/rate-limits, distributed locks, AI Gateway streaming, Pages static releases, and remote dev sessions.

## Responsibilities & Invariants

- Routes live tenant traffic from `arc-swap` HMAC-signed snapshots (`supacloud.data-plane-snapshot.v1`) so authenticated REST/Functions/Storage/Cache traffic continues uninterrupted even while the control plane restarts.
- Consolidates the private `pgredis` L1 `moka` cache + PostgreSQL `LISTEN/NOTIFY` invalidation bus + 4 GCRA/sliding-window rate limiters, 4-state idempotency barriers, distributed fencing locks, direct `202 Accepted` PGMQ `backgroundRoutes` enqueue, and `cap-std`-confined Pages asset serving.

## Crate Metadata

- **Cargo Package**: `supacloud-data-gateway`
- **Targets**: Library (`supacloud_data_gateway`) + Binary (`supacloud-data-gateway`)
- **Internal Workspace Dependencies**: `supacloud-ai-gateway`, `supacloud-contracts`, `supacloud-dataplane-core`, `supacloud-fs-authority`, `supacloud-runtime-core`
- **Source Modules**: `src/ai_gateway.rs`, `src/auth_admin.rs`, `src/capability.rs`, `src/data_kernels.rs`, `src/frontend_plane.rs`, `src/function_auth.rs`, `src/gateway.rs`, `src/legacy_storage_compat_routes.rs`, `src/lib.rs`, `src/locks.rs`, `src/main.rs`, `src/pgredis`, `src/sdk_proxy.rs`, `src/server`, `src/server.rs`, `src/storage_compat.rs`, `src/storage_compat_tus.rs`, `src/storage_engine`, `src/storage_plane.rs`, `src/storage_security.rs`, `src/storage_security_routes.rs`, `src/storage_transform_routes.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-data-gateway --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-data-gateway --locked
```

## Related Specifications

[Multi-Tenant Architecture](../../docs/architecture-multi-tenant.md) · [Private Cache Plane (`pgredis`)](../../docs/pgredis-runtime.md) · [Rust Workspace Inventory](../README.md)
