# supacloud-dataplane-core (`crates/dataplane-core`)

Shared data-plane kernel reused across `supacloud-data-gateway`, `supacloud-pingap-edge`, and `supacloud-standalone`.

## Responsibilities & Invariants

- Implements Postrust query/header guardrails (`postrust_guard.rs`), Edge Function JWT and opaque `sb_*` API key authorization decisions (`auth_kernel.rs`), and stateless Storage signed-URL / path normalization protocols (`storage_protocol.rs`, `storage_helpers.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-dataplane-core`
- **Targets**: Library (`supacloud_dataplane_core`)
- **Internal Workspace Dependencies**: `supacloud-contracts`
- **Source Modules**: `src/auth_kernel.rs`, `src/lib.rs`, `src/postrust_guard.rs`, `src/storage_helpers.rs`, `src/storage_protocol.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-dataplane-core --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-dataplane-core --locked
```

## Related Specifications

[Multi-Tenant Control & Data Plane Architecture](../../docs/architecture-multi-tenant.md) · [Rust Workspace Inventory](../README.md)
