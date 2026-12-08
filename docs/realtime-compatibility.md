# Realtime compatibility scope

This document freezes what “100% compatible” means for the published Realtime
surface. It is anchored to upstream Realtime **v2.150.0** and to
`@supabase/realtime-js` **2.120.0**, the versions the platform pins. A change to
either anchor requires re-running the evidence below.

It is not a claim that every upstream feature is implemented. Unsupported
surfaces must fail explicitly and are listed here so they are not mistaken for
missing work.

## Must be 100%

| Surface | Evidence |
| --- | --- |
| Phoenix V2 wire frames (`phx_join`, `phx_reply`, `heartbeat`, `phx_leave`, `access_token`) | `crates/realtime-gateway/src/protocol.rs`, `crates/realtime-gateway/tests/websocket.rs` |
| JWT verification, refresh, tenant isolation, fail-closed upgrade | `crates/realtime-gateway/src/server.rs`, `tests/websocket.rs` |
| Broadcast with `self` / `ack`; presence `track` / `untrack` / `state` / `diff` / `key` / `enabled` | `crates/realtime-gateway/src/broadcast.rs`, `presence.rs`, `tests/websocket.rs` |
| `postgres_changes`: ids, events, filters, selected columns, `record` / `old_record`, `errors`, RLS via `realtime.subscription` + `realtime.apply_rls`, 413 for oversized records | `crates/realtime-gateway/tests/cdc.rs` |
| Private channels: `realtime.messages` SELECT decides read, INSERT decides write; denied joins and broadcasts fail closed | `crates/realtime-gateway/src/authorize.rs`, `tests/cdc.rs` |
| Database broadcasts from `realtime.send()` / `realtime.broadcast_changes()` | `crates/realtime-gateway/src/postgres.rs` (`poll_broadcasts`), `tests/cdc.rs` |
| `realtime.messages` daily partitions | `packages/management-api/src/db/realtime-tenant-schema/index.ts`, gateway rolling window |
| Leave/disconnect removes subscription rows and presence | `crates/realtime-gateway/src/server.rs`, `broadcast.rs` |

## Explicitly out of scope

These are documented non-goals for the current release. They must not be
silently accepted when the client asks for them.

| Surface | Behaviour |
| --- | --- |
| VSN 1.0.0 (legacy Phoenix protocol) | Not served. Clients connect with the default 2.0.0. |
| Broadcast replay (`broadcast.replay`, `replication_ready`, persisted TTL) | Not implemented; replay config is not honoured. |
| `channel.send()` REST fallback | Not part of the contract; use the WebSocket path. `realtime-js` already marks the automatic fallback as deprecated. |
| Upstream internal admin API (`/api/tenants`, `/api/channels`, `/api/ping`) | SupaCloud uses its own Management API and tenant registration payload. |
| Elixir rollback parity | `SUPACLOUD_REALTIME_ENGINE=container` remains an emergency rollback, not a second compatibility target. |
| Multi-node fan-out / HA | Single-node only. The stable baseline explicitly does not claim HA. |
| Binary broadcasts | Not served by the full gateway. |
| Presence at extreme scale (many keys per connection, large merge windows) | Single-key channels at normal scale only. |

## Verification

```bash
cd crates/realtime-gateway
cargo test
```

`tests/cdc.rs` requires a PostgreSQL with the `wal2json` output plugin; when it
is missing locally the fixture prints why and skips. CI installs it, and the
private-channel, database-broadcast and RLS cases must not be skipped there.