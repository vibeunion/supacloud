# supacloud-jit-gateway (`crates/jit-gateway`)

Ephemeral CIDR-restricted Just-In-Time (JIT) PostgreSQL TCP access gateway (`6600-6699`, control `:9012`) with TTL auto-revocation and wake-on-connect.

## Responsibilities & Invariants

- Issues short-lived, source-CIDR-fenced TCP proxy listeners (`gateway.rs`, `policy.rs`, `wake_proxy.rs`) bound to least-privileged temporary database roles so operators and migrations never require permanent public `5432` exposure.
- Automatically terminates active streams and revokes temporary database credentials immediately upon TTL expiry or explicit revocation.

## Crate Metadata

- **Cargo Package**: `supacloud-jit-gateway`
- **Targets**: Library (`supacloud_jit_gateway`) + Binary (`supacloud-jit-gateway`)
- **Internal Workspace Dependencies**: `supacloud-runtime-core`
- **Source Modules**: `src/contract.rs`, `src/entry.rs`, `src/gateway.rs`, `src/lib.rs`, `src/main.rs`, `src/policy.rs`, `src/wake_proxy.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-jit-gateway --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-jit-gateway --locked
```

## Related Specifications

[Multi-Tenant Control & Data Plane Architecture](../../docs/architecture-multi-tenant.md) · [Rust Workspace Inventory](../README.md)
