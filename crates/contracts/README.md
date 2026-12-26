# supacloud-contracts (`crates/contracts`)

Zero-I/O canonical wire schemas (`contracts/wire.schema.json`), Release Saga v2 state contracts, SQL rollback safety lexer, and HMAC-SHA256 snapshot signing primitives.

## Responsibilities & Invariants

- Defines `supacloud.release-control.v2`, `supacloud.project-release-apply.v1`, `supacloud.project-release-checkpoint.v1`, and `supacloud.data-plane-snapshot.v1`, parity-tested byte-for-byte against `@supacloud/delivery`.
- Enforces 64 KiB public error/receipt payload caps and automatic 26-key credential redaction (`public_payload.rs`), plus dollar-quote-aware PostgreSQL DDL rollback safety classification (`migration_safety.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-contracts`
- **Targets**: Library (`supacloud_contracts`)
- **Internal Workspace Dependencies**: None (leaf foundation crate)
- **Source Modules**: `src/lib.rs`, `src/migration_safety.rs`, `src/public_payload.rs`, `src/release_v2.rs`, `src/runtime_contracts.rs`, `src/saga.rs`, `src/snapshot.rs`, `src/wire_schema.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-contracts --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-contracts --locked
```

## Related Specifications

[Rust Autonomous Operations & Release Saga](../../docs/rust-ops-cutover.md) · [Rust Workspace Inventory](../README.md)
