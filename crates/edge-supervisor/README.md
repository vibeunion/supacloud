# supacloud-edge-supervisor (`crates/edge-supervisor`)

Pure-Rust `:9005` Edge Runtime gateway supervisor providing SSRF/CIDR egress guards, Linux cgroup v2 memory-pressure hysteresis, constant-time JWT `x-supacloud-jwt-sub` verification, and demand-spawned worker supervision.

## Responsibilities & Invariants

- Verifies bearer JWTs before worker dispatch to strip and inject trusted `x-supacloud-jwt-sub` headers (`jwt_verifier.rs`), and enforces per-project outbound egress policies (`egress_policy.rs`).
- Applies Linux cgroup v2 memory admission hysteresis (`memory_pressure.rs`), bytecode cache attestation, encrypted tenant secret injection, and OTLP telemetry batching (`host_plane.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-edge-supervisor`
- **Targets**: Library (`supacloud_edge_supervisor`) + Binary (`supacloud-edge-supervisor`)
- **Internal Workspace Dependencies**: `supacloud-contracts`, `supacloud-runtime-core`
- **Source Modules**: `src/egress_policy.rs`, `src/host_plane.rs`, `src/jwt_verifier.rs`, `src/lib.rs`, `src/main.rs`, `src/memory_pressure.rs`, `src/server.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-edge-supervisor --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-edge-supervisor --locked
```

## Related Specifications

[Edge Runtime, Background Functions & Realtime Guide](../../docs/edge-runtime-guide.md) · [Rust Workspace Inventory](../README.md)
