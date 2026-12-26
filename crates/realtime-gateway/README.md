# supacloud-realtime-gateway (`crates/realtime-gateway`)

Pure-Rust multi-tenant Realtime WebSocket gateway (`:4000`) implementing `wal2json` logical replication CDC, `realtime.messages` RLS authorization, Broadcast, Presence, and durable CRDT retention.

## Responsibilities & Invariants

- Default hosted Realtime engine (`SUPACLOUD_REALTIME_ENGINE=rust`), enforcing `SELECT` / `INSERT` RLS policies on `realtime.messages` for private topics (`authorize.rs`) and polling database-emitted `realtime.send()` / `realtime.broadcast_changes()` events.
- Manages rolling daily `realtime.messages` partitions, `wal2json` slot consumption (`shape_cdc.rs`), and bounded CRDT/shape retention (`crdt_retention.rs`, `shape_retention.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-realtime-gateway`
- **Targets**: Library (`supacloud_realtime_gateway`) + Binary (`supacloud-realtime-gateway`)
- **Internal Workspace Dependencies**: `supacloud-realtime-core`, `supacloud-runtime-core`
- **Source Modules**: `src/authorize.rs`, `src/broadcast.rs`, `src/contract.rs`, `src/crdt.rs`, `src/crdt_retention.rs`, `src/crdt_store.rs`, `src/filter.rs`, `src/lib.rs`, `src/main.rs`, `src/postgres.rs`, `src/presence.rs`, `src/protocol.rs`, `src/server.rs`, `src/shape_cdc.rs`, `src/shape_retention.rs`, `src/shape_snapshot.rs`, `src/shape_snapshot_handlers.rs`, `src/shape_store.rs`, `src/shape_stream.rs`, `src/subscriptions.rs`, `src/tenant.rs`, `src/wal.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-realtime-gateway --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-realtime-gateway --locked
```

## Related Specifications

[Edge Runtime & Realtime Gateway Guide](../../docs/edge-runtime-guide.md#realtime-gateway-model) · [Rust Workspace Inventory](../README.md)
