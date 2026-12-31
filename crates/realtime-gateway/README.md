# supacloud-realtime-gateway (`crates/realtime-gateway`)

Pure-Rust multi-tenant Realtime WebSocket gateway (`:4000`) implementing built-in PostgreSQL `pgoutput` logical replication streaming (`CopyBoth`), row-free `table_invalidated` Broadcast ticks, `realtime.messages` RLS authorization, Broadcast, Presence, Local-First Shapes (`/realtime/v1/shapes`), and durable CRDT rooms (`/realtime/v1/crdt`).

## Responsibilities & Invariants

- Sole hosted and standalone Realtime engine (legacy Elixir `SUPACLOUD_REALTIME_ENGINE=container` rollback and `postgres_changes` / `realtime.subscription` / `realtime.apply_rls` are retired).
- Consumes built-in PostgreSQL `pgoutput` (proto_version `1`) directly over PGv3 `CopyBoth` (`src/pgoutput.rs`) with zero idle SQL polling and zero dependency on `wal2json`, coalescing committed transactions into row-free `table_invalidated` Broadcast ticks (`{ schema, table, op, lsn, commit_ts_ms }`) and routing row mutations into `ShapeStreamHub`.
- Enforces `SELECT` / `INSERT` RLS policies on `realtime.messages` for private topics (`authorize.rs`), manages rolling daily `realtime.messages` partitions, and bounds CRDT/shape retention (`crdt_retention.rs`, `shape_retention.rs`).

## Crate Metadata

- **Cargo Package**: `supacloud-realtime-gateway`
- **Targets**: Library (`supacloud_realtime_gateway`) + Binary (`supacloud-realtime-gateway`)
- **Internal Workspace Dependencies**: `supacloud-realtime-core`, `supacloud-runtime-core`
- **Source Modules**: `src/authorize.rs`, `src/broadcast.rs`, `src/contract.rs`, `src/crdt.rs`, `src/crdt_retention.rs`, `src/crdt_store.rs`, `src/filter.rs`, `src/lib.rs`, `src/main.rs`, `src/pgoutput.rs`, `src/postgres.rs`, `src/presence.rs`, `src/protocol.rs`, `src/server.rs`, `src/shape_cdc.rs`, `src/shape_retention.rs`, `src/shape_snapshot.rs`, `src/shape_snapshot_handlers.rs`, `src/shape_store.rs`, `src/shape_stream.rs`, `src/tenant.rs`, `src/wal.rs`

## Focused Verification

```bash
cargo clippy --manifest-path crates/Cargo.toml -p supacloud-realtime-gateway --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p supacloud-realtime-gateway --locked
```

## Related Specifications

[Edge Runtime & Realtime Gateway Guide](../../docs/edge-runtime-guide.md#realtime-gateway-model) · [Rust Workspace Inventory](../README.md)
