# supacloud-realtime-core (`crates/realtime-core`)

Transport-agnostic SupaCloud Realtime Phoenix-wire protocol, row-level CDC filter evaluator, Presence state tracker, and `yrs` CRDT synchronization core.

## Responsibilities & Invariants

- Implements deterministic Phoenix channel framing (`protocol.rs`), Postgres CDC filter predicates (`filter.rs`), Presence diff tracking (`presence.rs`), shape subscriptions (`shape.rs`), and conflict-free `yrs` document state (`crdt.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-realtime-core`
- **Targets**: Library (`supacloud_realtime_core`)
- **Internal Workspace Dependencies**: None (leaf foundation crate)
- **Source Modules**: `src/crdt.rs`, `src/filter.rs`, `src/lib.rs`, `src/presence.rs`, `src/protocol.rs`, `src/search_fusion.rs`, `src/session.rs`, `src/shape.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-realtime-core --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-realtime-core --locked
```

## Related Specifications

[Edge Runtime & Realtime Gateway Guide](../../docs/edge-runtime-guide.md#realtime-gateway-model) · [Rust Workspace Inventory](../README.md)
