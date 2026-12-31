# SupaCloud Realtime Adapter

`@supacloud/js/realtime` provides a pluggable Realtime Channel facade for SupaCloud's native `pgoutput` streaming engine (`supacloud-realtime-gateway`).

---

## 1. Features

- **Unified Broadcast & Presence API**:
  - `channel.onTableInvalidated(filter, callback)` — subscribes to row-free `table_invalidated` Broadcast ticks (`{ schema, table, op, lsn, commit_ts_ms }`).
  - `channel.on('broadcast', filter, callback)`
  - `channel.on('presence', filter, callback)`
  - `channel.subscribe(callback)` / `channel.unsubscribe()`
  - `channel.send(broadcast)`
  - `channel.track(payload)` / `channel.untrack()` / `channel.presenceState()`
- **Retired `postgres_changes`**:
  - Calling `channel.on('postgres_changes', ...)` throws a deterministic retirement error. Use `onTableInvalidated` + `x-supacloud-min-lsn` refetch or Local-First Shapes (`/realtime/v1/shapes`).
- **Custom Transport Interface**:
  - Implement `RealtimeTransport` to route messages through any broker or backend service.
  - Built-in `MemoryRealtimeTransport` for zero-setup local testing and in-memory event dispatch.

---

## 2. Basic Usage

```typescript
import { createRealtimeAdapter } from "@supacloud/js/realtime";

const realtime = createRealtimeAdapter();

const channel = realtime.channel("invalidation:public:messages")
  .onTableInvalidated(
    { schema: "public", table: "messages", op: "*" },
    (tick) => {
      console.log("Table invalidated:", tick.table, tick.op, tick.lsn);
    },
  )
  .on("broadcast", { event: "cursor" }, ({ payload }) => {
    console.log("Cursor position:", payload);
  })
  .on("presence", { event: "sync" }, () => {
    console.log("Online users:", channel.presenceState());
  })
  .subscribe((status) => {
    if (status === "SUBSCRIBED") {
      console.log("Connected to channel");
    }
  });

// Broadcast
await channel.send({
  type: "broadcast",
  event: "cursor",
  payload: { x: 100, y: 250 },
});

// Presence
await channel.track({ username: "alice", online_at: new Date().toISOString() });
```

---

## 3. Integration with `createSupaCloudClient`

When instantiating the main platform client, an optional `realtimeTransport` can be supplied to override the default transport:

```typescript
import { createSupaCloudClient } from "@supacloud/js";
import { MemoryRealtimeTransport } from "@supacloud/js/realtime";

const client = createSupaCloudClient({
  supabase,
  managementApiUrl: "https://api.example.com",
  projectRef: "default",
  realtimeTransport: new MemoryRealtimeTransport(),
});

const channel = client.channel("room-1");
```
