import { describe, expect, it } from "bun:test";
import {
  createRealtimeAdapter,
  MemoryRealtimeTransport,
  SupaCloudRealtimeChannel,
  type TableInvalidationTick,
} from "./realtime.js";

describe("Realtime Adapter — Channel Lifecycle & Subscriptions", () => {
  it("subscribes and receives SUBSCRIBED status", () => {
    const transport = new MemoryRealtimeTransport();
    const channel = new SupaCloudRealtimeChannel("test-room", transport);

    let status = "";
    channel.subscribe((s) => {
      status = s;
    });

    expect(status).toBe("SUBSCRIBED");
    expect(channel.state).toBe("SUBSCRIBED");
  });

  it("unsubscribes and updates state to CLOSED", async () => {
    const transport = new MemoryRealtimeTransport();
    const channel = new SupaCloudRealtimeChannel("test-room", transport);

    let finalStatus = "";
    channel.subscribe((s) => {
      finalStatus = s;
    });
    expect(finalStatus).toBe("SUBSCRIBED");

    const res = await channel.unsubscribe();
    expect(res).toBe("ok");
    expect(finalStatus).toBe("CLOSED");
    expect(channel.state).toBe("CLOSED");
  });
});

describe("Realtime Adapter — Table Invalidation & Retired postgres_changes", () => {
  it("fails closed when registering a retired postgres_changes listener", () => {
    const transport = new MemoryRealtimeTransport();
    const channel = new SupaCloudRealtimeChannel("invalidation:public:messages", transport);

    expect(() =>
      Reflect.apply(channel.on, channel, [
        "postgres_changes",
        { event: "*", schema: "public", table: "messages" },
        () => {},
      ]),
    ).toThrow("postgres_changes has been retired");
  });

  it("dispatches filtered table_invalidated broadcast ticks", () => {
    const transport = new MemoryRealtimeTransport();
    const channel = new SupaCloudRealtimeChannel("invalidation:public:messages", transport);

    const received: TableInvalidationTick[] = [];
    channel.onTableInvalidated(
      { schema: "public", table: "messages", op: "INSERT" },
      (tick) => {
        received.push(tick);
      },
    );

    channel.subscribe();

    // 1. Matching tick
    transport.send({
      topic: "invalidation:public:messages",
      event: "broadcast",
      payload: {
        type: "broadcast",
        event: "table_invalidated",
        payload: {
          schema: "public",
          table: "messages",
          op: "INSERT",
          lsn: "0/120",
          commit_ts_ms: 1700,
        },
      },
    });
    // 2. Non-matching op
    transport.send({
      topic: "invalidation:public:messages",
      event: "broadcast",
      payload: {
        type: "broadcast",
        event: "table_invalidated",
        payload: {
          schema: "public",
          table: "messages",
          op: "DELETE",
          lsn: "0/130",
        },
      },
    });
    // 3. Non-matching table
    transport.send({
      topic: "invalidation:public:messages",
      event: "broadcast",
      payload: {
        type: "broadcast",
        event: "table_invalidated",
        payload: {
          schema: "public",
          table: "orders",
          op: "INSERT",
          lsn: "0/140",
        },
      },
    });

    expect(received).toEqual([
      {
        schema: "public",
        table: "messages",
        op: "INSERT",
        lsn: "0/120",
        commit_ts_ms: 1700,
      },
    ]);
  });

  it("supports wildcard '*' for table invalidation filter", () => {
    const transport = new MemoryRealtimeTransport();
    const channel = new SupaCloudRealtimeChannel("supacloud-query-invalidation", transport);

    const received: TableInvalidationTick[] = [];
    channel.onTableInvalidated({ schema: "*", table: "*", op: "*" }, (tick) => {
      received.push(tick);
    });

    channel.subscribe();

    transport.send({
      topic: "supacloud-query-invalidation",
      event: "broadcast",
      payload: {
        type: "broadcast",
        event: "table_invalidated",
        payload: {
          schema: "custom_schema",
          table: "any_table",
          op: "UPDATE",
          lsn: "0/200",
        },
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0]!.op).toBe("UPDATE");
    expect(received[0]!.lsn).toBe("0/200");
  });
});

describe("Realtime Adapter — Broadcast & Presence", () => {
  it("broadcasts messages across multiple channels via shared transport", async () => {
    const transport = new MemoryRealtimeTransport();
    const channelA = new SupaCloudRealtimeChannel("room-chat", transport);
    const channelB = new SupaCloudRealtimeChannel("room-chat", transport);

    const receivedB: unknown[] = [];
    channelB.on("broadcast", { event: "cursor-move" }, (payload) => {
      receivedB.push(payload.payload);
    });

    channelA.subscribe();
    channelB.subscribe();

    const result = await channelA.send({
      type: "broadcast",
      event: "cursor-move",
      payload: { x: 120, y: 340 },
    });

    expect(result).toBe("ok");
    expect(receivedB.length).toBe(1);
    expect(receivedB[0]).toEqual({ x: 120, y: 340 });
  });

  it("broadcasts to self when config.broadcast.self is true", async () => {
    const transport = new MemoryRealtimeTransport();
    const channel = new SupaCloudRealtimeChannel("room-chat", transport, {
      broadcast: { self: true },
    });

    const received: unknown[] = [];
    channel.on("broadcast", { event: "ping" }, (payload) => {
      received.push(payload.payload);
    });

    channel.subscribe();

    await channel.send({
      type: "broadcast",
      event: "ping",
      payload: { time: 123 },
    });

    expect(received.length).toBe(1);
    expect(received[0]).toEqual({ time: 123 });
  });

  it("tracks and untracks presence", async () => {
    const transport = new MemoryRealtimeTransport();
    const channel = new SupaCloudRealtimeChannel("presence-room", transport, {
      presence: { key: "user-123" },
    });

    let syncState: unknown = null;
    let joinState: unknown = null;
    let leaveState: unknown = null;

    channel.on("presence", { event: "sync" }, (state) => {
      syncState = state;
    });
    channel.on("presence", { event: "join" }, (join) => {
      joinState = join;
    });
    channel.on("presence", { event: "leave" }, (leave) => {
      leaveState = leave;
    });

    channel.subscribe();

    // Track
    const trackRes = await channel.track({ username: "alice", status: "online" });
    expect(trackRes).toBe("ok");

    const presences = channel.presenceState<{ username: string; status: string }>();
    expect(presences["user-123"]).toBeDefined();
    expect(presences["user-123"].length).toBe(1);
    expect(presences["user-123"]?.[0]?.username).toBe("alice");
    expect(joinState).not.toBeNull();
    expect(syncState).not.toBeNull();

    // Untrack
    const untrackRes = await channel.untrack();
    expect(untrackRes).toBe("ok");
    expect(channel.presenceState()["user-123"]).toBeUndefined();
    expect(leaveState).not.toBeNull();
  });

  it("creates adapter with createRealtimeAdapter factory", () => {
    const adapter = createRealtimeAdapter();
    const channel = adapter.channel("room-factory");
    expect(channel).toBeInstanceOf(SupaCloudRealtimeChannel);
    expect(channel.topic).toBe("room-factory");
  });
});
