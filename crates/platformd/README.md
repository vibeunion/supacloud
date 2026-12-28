# supacloud-platformd (`crates/platformd`)

Unified `#![forbid(unsafe_code)]` multicall platform binary (`supacloud-platformd` / `/usr/local/bin/supacloud`) dispatching control-plane, data-plane, worker, gateway, standalone, and CLI personalities via `argv[0]` or subcommand.

## Responsibilities & Invariants

- Consolidates `control-bff`, `studio-host`, `opsd`, `data-gateway`, `worker-supervisor`, `edge-supervisor`, `pingap-edge`, `jit-gateway`, `standalone`, `installer`, `ops-tooling`, `db-governance`, `cli`, and `admin-cli` into a single static musl release artifact (`personality.rs`).
- Reduces air-gap bundle size and guarantees atomic version alignment across cooperating daemons on managed Linux hosts.

## Crate Metadata

- **Cargo Package**: `supacloud-platformd`
- **Targets**: Binary (`supacloud-platformd`)
- **Internal Workspace Dependencies**: `supacloud-admin-cli`, `supacloud-cli`, `supacloud-contracts`, `supacloud-control-bff`, `supacloud-data-gateway`, `supacloud-db-governance`, `supacloud-edge-supervisor`, `supacloud-fs-authority`, `supacloud-installer`, `supacloud-jit-gateway`, `supacloud-meta-db`, `supacloud-ops-tooling`, `supacloud-opsd`, `supacloud-pingap-edge`, `supacloud-runtime-core`, `supacloud-standalone`, `supacloud-studio-host`, `supacloud-worker-supervisor`
- **Source Modules**: `src/control_plane_ops.rs`, `src/main.rs`, `src/personality.rs`, `src/support.rs`, `src/top_level.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-platformd --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-platformd --locked
```

## Related Specifications

[Multi-Tenant Architecture](../../docs/architecture-multi-tenant.md) · [Rust Autonomous Operations](../../docs/rust-ops-cutover.md) · [Environment Reference](../../docs/environment-reference.md) · [Rust Workspace Inventory](../README.md)
