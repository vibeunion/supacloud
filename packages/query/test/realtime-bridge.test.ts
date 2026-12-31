import { expect, test } from "bun:test";
import { createQueryAdapter, type QueryClientLike, type QueryKey } from "../src/index.js";
import {
  applyRealtimeRowPatch,
  bindRealtimeInvalidation,
  comparePgLsn,
  createOptimisticMutationOptions,
  defineOptimisticUpdate,
  type RealtimeChannelLike,
} from "../src/realtime-bridge.js";

test("comparePgLsn orders HI/LO hex WAL LSN strings accurately", () => {
  expect(comparePgLsn("0/100", "0/200")).toBe(-1);
  expect(comparePgLsn("1/10", "0/FFFFFFFF")).toBe(1);
  expect(comparePgLsn("0/1a", "0/1A")).toBe(0);
  expect(comparePgLsn("invalid", "0/10")).toBe(0);
});

test("bindRealtimeInvalidation coalesces table_invalidated broadcast ticks and tracks monotonic LSN", async () => {
  type Listener = {
    type: string;
    filter: { event: string };
    cb: (envelope: unknown) => void;
  };
  const listeners: Listener[] = [];
  let subscribedTopic = "";
  let unsubscribed = false;

  const channel: RealtimeChannelLike = {
    on(type, filter, cb) {
      listeners.push({ type, filter, cb });
      return channel;
    },
    subscribe() {
      return channel;
    },
    async unsubscribe() {
      unsubscribed = true;
    },
  };

  const invalidatedTagSets: Array<{ tags: string[]; lsn: string | null }> = [];
  const registeredQueries: Array<{ queryKey: QueryKey; meta?: Record<string, unknown> }> = [
    { queryKey: ["supacloud", "tenant-1", "orders"], meta: { tags: ["orders:list"] } },
    { queryKey: ["supacloud", "tenant-1", "order", "UPDATE"], meta: { tags: ["orders:UPDATE"] } },
    { queryKey: ["supacloud", "tenant-1", "profile"], meta: { tags: ["users:me"] } },
  ];

  const invalidatedKeys: string[] = [];
  const queryClient: QueryClientLike = {
    async invalidateQueries(filters) {
      for (const q of registeredQueries) {
        if (!filters.predicate || filters.predicate(q)) {
          invalidatedKeys.push(JSON.stringify(q.queryKey));
        }
      }
    },
  };

  const bridge = bindRealtimeInvalidation({
    realtime: {
      channel: (topic) => {
        subscribedTopic = topic;
        return channel;
      },
    },
    queryClient,
    keyPrefix: ["supacloud", "tenant-1"],
    debounceMs: 10,
    bindings: [
      {
        schema: "public",
        table: "orders",
        event: "*",
        tags: ["orders:list"],
        resolveTags: (tick) => [`orders:${tick.op}`],
      },
    ],
    onInvalidated: (tags, meta) => invalidatedTagSets.push({ tags: [...tags], lsn: meta.lsn }),
  });

  expect(subscribedTopic).toBe("supacloud-query-invalidation");
  expect(listeners).toHaveLength(1);
  expect(listeners[0]!.type).toBe("broadcast");
  expect(listeners[0]!.filter.event).toBe("table_invalidated");

  // Unmatched table is ignored for invalidation (LSN still advances monotonically)
  listeners[0]!.cb({
    type: "broadcast",
    event: "table_invalidated",
    payload: { schema: "public", table: "audit", op: "INSERT", lsn: "0/10" },
  });
  expect(bridge.stats().eventsReceived).toBe(0);
  expect(bridge.latestLsn()).toBe("0/10");

  // Burst 2 ticks for orders (out-of-order LSN verifies monotonic tracking)
  listeners[0]!.cb({
    type: "broadcast",
    event: "table_invalidated",
    payload: { schema: "public", table: "orders", op: "UPDATE", lsn: "0/200", commit_ts_ms: 1700 },
  });
  listeners[0]!.cb({
    schema: "public",
    table: "orders",
    op: "INSERT",
    lsn: "0/180",
  });

  expect(bridge.stats().eventsReceived).toBe(2);
  expect(bridge.latestLsn()).toBe("0/200");
  await bridge.flush();
  expect(bridge.stats().invalidationsTriggered).toBe(1);
  expect(invalidatedTagSets[0]).toEqual({
    tags: ["orders:list", "orders:UPDATE", "orders:INSERT"],
    lsn: "0/200",
  });
  expect(invalidatedKeys).toHaveLength(2);
  expect(invalidatedKeys.some((k) => k.includes("profile"))).toBe(false);

  await bridge.unsubscribe();
  expect(unsubscribed).toBe(true);
});

test("createOptimisticMutationOptions applies optimistic data and rolls back on failure", async () => {
  const cache = new Map<string, unknown>();
  const key = (op: string): QueryKey => ["supacloud", "tenant-1", op];
  cache.set(JSON.stringify(key("orders")), [{ id: "1", status: "pending" }]);

  const invalidated: string[] = [];
  const queryClient: QueryClientLike = {
    async cancelQueries() {},
    getQueryData<T>(qk: QueryKey) {
      return cache.get(JSON.stringify(qk)) as T | undefined;
    },
    setQueryData<T>(qk: QueryKey, updater: T | ((old: T | undefined) => T)) {
      const k = JSON.stringify(qk);
      const next = typeof updater === "function"
        ? (updater as (old: T | undefined) => T)(cache.get(k) as T | undefined)
        : updater;
      cache.set(k, next);
      return next;
    },
    async invalidateQueries(filters) {
      const ordersMeta = { queryKey: key("orders"), meta: { tags: ["orders"] } };
      if (!filters.predicate || filters.predicate(ordersMeta)) {
        invalidated.push("orders");
      }
    },
  };

  let shouldFail = true;
  const procedure = Object.assign(
    async (_input: { id: string }) => {
      if (shouldFail) throw new Error("COMMAND_REJECTED");
      return { ok: true };
    },
    {
      __supacloudProcedure: {
        key: "orders.markPaid",
        method: "POST",
        path: "/orders/mark-paid",
        kind: "mutation" as const,
        idempotency: "required" as const,
        invalidateTags: ["orders"],
      },
      __supacloudInput: undefined as unknown as { id: string },
    },
  );

  const adapter = createQueryAdapter(
    { orders: { markPaid: { mutate: procedure } } },
    { keyPrefix: ["tenant-1"], queryClient },
  );

  const opts = createOptimisticMutationOptions(adapter.orders.markPaid, {
    queryClient,
    optimisticUpdates: (vars) => [
      defineOptimisticUpdate(key("orders"), (prev: Array<{ id: string; status: string }> | undefined) =>
        (prev ?? []).map((row) => (row.id === vars.input.id ? { ...row, status: "paid" } : row)),
      ),
    ],
  });

  const vars = { input: { id: "1" }, execution: { idempotencyKey: "k-1" } };
  const snapshot = await opts.onMutate(vars);
  expect(cache.get(JSON.stringify(key("orders")))).toEqual([{ id: "1", status: "paid" }]);

  try {
    await opts.mutationFn(vars);
  } catch (err) {
    await opts.onError(err, vars, snapshot);
  }
  expect(cache.get(JSON.stringify(key("orders")))).toEqual([{ id: "1", status: "pending" }]);

  shouldFail = false;
  const res = await opts.mutationFn(vars);
  await opts.onSuccess(res, vars, snapshot);
  expect(invalidated).toEqual(["orders"]);
});

test("applyRealtimeRowPatch patches collection/single caches in-place as a pure helper", () => {
  const cache = new Map<string, unknown>([
    [
      JSON.stringify(["tenant-1", "open-orders"]),
      [{ id: "ord-1", status: "open", amount: 10 }],
    ],
    [
      JSON.stringify(["tenant-1", "order", "ord-2"]),
      { id: "ord-2", status: "open", amount: 25 },
    ],
  ]);

  const queryClient: QueryClientLike = {
    async invalidateQueries() {},
    getQueryData<T>(queryKey: QueryKey): T | undefined {
      return cache.get(JSON.stringify(queryKey)) as T | undefined;
    },
    setQueryData<T>(queryKey: QueryKey, updater: T | ((old: T | undefined) => T)): T | undefined {
      const k = JSON.stringify(queryKey);
      const next = typeof updater === "function"
        ? (updater as (old: T | undefined) => T)(cache.get(k) as T | undefined)
        : updater;
      cache.set(k, next);
      return next;
    },
  };

  const listKey: QueryKey = ["tenant-1", "open-orders"];
  const singleKey: QueryKey = ["tenant-1", "order", "ord-2"];

  expect(
    applyRealtimeRowPatch(
      queryClient,
      { queryKey: listKey, mode: "collection", matchesFilter: (row) => row.status === "open" },
      { schema: "public", table: "orders", eventType: "INSERT", new: { id: "ord-2", status: "open", amount: 25 }, old: {} },
    ),
  ).toBe(true);
  expect(cache.get(JSON.stringify(listKey))).toHaveLength(2);

  // Update ord-2 to closed -> removed from open-orders collection + updated in single detail cache
  const closedPayload = {
    schema: "public",
    table: "orders",
    eventType: "UPDATE",
    new: { id: "ord-2", status: "closed", amount: 25 },
    old: { id: "ord-2", status: "open" },
  };
  expect(
    applyRealtimeRowPatch(
      queryClient,
      { queryKey: listKey, mode: "collection", matchesFilter: (row) => row.status === "open" },
      closedPayload,
    ),
  ).toBe(true);
  expect(
    applyRealtimeRowPatch(queryClient, { queryKey: singleKey, mode: "single" }, closedPayload),
  ).toBe(true);

  // Delete ord-1 -> removed from collection cache
  expect(
    applyRealtimeRowPatch(
      queryClient,
      { queryKey: listKey, mode: "collection" },
      { schema: "public", table: "orders", eventType: "DELETE", new: {}, old: { id: "ord-1" } },
    ),
  ).toBe(true);

  expect(cache.get(JSON.stringify(listKey))).toEqual([]);
  expect(cache.get(JSON.stringify(singleKey))).toEqual({ id: "ord-2", status: "closed", amount: 25 });
});
