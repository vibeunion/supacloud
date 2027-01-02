import { describe, expect, it } from "bun:test";
import {
  createRealtimeAdapter,
  MemoryRealtimeTransport,
  SupaCloudRealtimeChannel,
  WebSocketRealtimeTransport,
  type RealtimeWebSocketLike,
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

describe("WebSocketRealtimeTransport — Phoenix v1 handshake", () => {
  it("awaits phx_join reply, handles presence_state/diff, and sends phx_leave on unsubscribe", async () => {
    const sentFrames: Array<{ topic: string; event: string; payload: Record<string, unknown>; ref?: string }> = [];
    let lastSocket: RealtimeWebSocketLike | null = null;
    let openedUrl = "";

    class FakeWebSocket implements RealtimeWebSocketLike {
      readyState = 0;
      onopen: ((ev: Event) => unknown) | null = null;
      onmessage: ((ev: MessageEvent) => unknown) | null = null;
      onerror: ((ev: Event) => unknown) | null = null;
      onclose: ((ev: CloseEvent) => unknown) | null = null;
      constructor(url: string | URL) {
        openedUrl = String(url);
        lastSocket = this;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.(new Event("open"));
        });
      }
      send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        const frame = JSON.parse(String(data)) as {
          topic: string;
          event: string;
          payload: Record<string, unknown>;
          ref?: string;
        };
        sentFrames.push(frame);
        if (frame.event === "phx_join") {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                topic: frame.topic,
                event: "phx_reply",
                payload: { status: "ok", response: {} },
                ref: frame.ref ?? null,
              }),
            } as MessageEvent);
          });
        }
      }
      close(): void {
        this.readyState = 3;
        this.onclose?.({} as CloseEvent);
      }
    }

    const transport = new WebSocketRealtimeTransport({
      url: "https://api.supacloud.example",
      apikey: "sb_pub_1",
      getAccessToken: () => "jwt_tok_1",
      WebSocketImpl: FakeWebSocket,
      heartbeatIntervalMs: 0,
    });
    const channel = new SupaCloudRealtimeChannel("realtime:room-1", transport, {
      presence: { key: "u1" },
    });

    const statuses: string[] = [];
    await new Promise<void>((resolve) => {
      channel.subscribe((status) => {
        statuses.push(status);
        if (status === "SUBSCRIBED") resolve();
      });
    });

    expect(openedUrl).toBe("wss://api.supacloud.example/realtime/v1/websocket?apikey=sb_pub_1&vsn=1.0.0");
    expect(statuses).toEqual(["SUBSCRIBED"]);
    expect(sentFrames[0]?.event).toBe("phx_join");
    expect(sentFrames[0]?.payload["access_token"]).toBe("jwt_tok_1");

    lastSocket?.onmessage?.({
      data: JSON.stringify({
        topic: "realtime:room-1",
        event: "presence_state",
        payload: { u2: { metas: [{ presence_ref: "r2", name: "Bob" }] } },
      }),
    } as MessageEvent);
    expect(channel.presenceState<{ name: string }>()["u2"]?.[0]?.name).toBe("Bob");

    lastSocket?.onmessage?.({
      data: JSON.stringify({
        topic: "realtime:room-1",
        event: "presence_diff",
        payload: { joins: {}, leaves: { u2: { metas: [{ presence_ref: "r2" }] } } },
      }),
    } as MessageEvent);
    expect(channel.presenceState()["u2"]).toBeUndefined();

    await channel.unsubscribe();
    expect(sentFrames.some((f) => f.event === "phx_leave")).toBe(true);
    transport.disconnect();
  });
});
