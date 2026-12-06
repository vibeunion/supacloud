import { expect, test } from "bun:test";
import { createQueryAdapter, type QueryClientLike, type QueryKey } from "../src/index.js";
import {
  applyRealtimeRowPatch,
  bindRealtimeInvalidation,
  createOptimisticMutationOptions,
  defineOptimisticUpdate,
  type RealtimeChangePayloadLike,
  type RealtimeChannelLike,
} from "../src/realtime-bridge.js";

test("bindRealtimeInvalidation coalesces CDC events and invalidates matching tagged queries", async () => {
  type Listener = {
    filter: { event: string; schema: string; table?: string };
    cb: (payload: RealtimeChangePayloadLike) => void;
  };
  const listeners: Listener[] = [];
  let unsubscribed = false;

  const channel: RealtimeChannelLike = {
    on(_type, filter, cb) {
      listeners.push({ filter, cb });
      return channel;
    },
    subscribe() {
      return channel;
    },
    async unsubscribe() {
      unsubscribed = true;
    },
  };

  const invalidatedTagSets: string[][] = [];
  const registeredQueries: Array<{ queryKey: QueryKey; meta?: Record<string, unknown> }> = [
    { queryKey: ["supacloud", "tenant-1", "orders"], meta: { tags: ["orders:list"] } },
    { queryKey: ["supacloud", "tenant-1", "order", "ord-42"], meta: { tags: ["orders:ord-42"] } },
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
    realtime: { channel: () => channel },
    queryClient,
    keyPrefix: ["supacloud", "tenant-1"],
    debounceMs: 10,
    bindings: [
      {
        schema: "public",
        table: "orders",
        event: "*",
        tags: ["orders:list"],
        resolveTags: (payload) => (payload.new.id ? [`orders:${String(payload.new.id)}`] : []),
      },
    ],
    onInvalidated: (tags) => invalidatedTagSets.push([...tags]),
  });

  // Burst 2 CDC updates for orders
  listeners[0]!.cb({
    schema: "public",
    table: "orders",
    eventType: "UPDATE",
    new: { id: "ord-42", status: "paid" },
    old: { id: "ord-42", status: "pending" },
  });
  listeners[0]!.cb({
    schema: "public",
    table: "orders",
    eventType: "INSERT",
    new: { id: "ord-99", status: "pending" },
    old: {},
  });

  expect(bridge.stats().eventsReceived).toBe(2);
  await bridge.flush();
  expect(bridge.stats().invalidationsTriggered).toBe(1);
  expect(invalidatedTagSets[0]).toEqual(["orders:list", "orders:ord-42", "orders:ord-99"]);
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

test("applyRealtimeRowPatch and bindRealtimeInvalidation patch collection/single caches in-place without refetching", async () => {
  type Listener = (payload: RealtimeChangePayloadLike) => void;
  const listeners: Listener[] = [];
  const channel: RealtimeChannelLike = {
    on(_type, _filter, cb) {
      listeners.push(cb);
      return channel;
    },
    subscribe() {
      return channel;
    },
    async unsubscribe() {},
  };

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

  let invalidations = 0;
  const queryClient: QueryClientLike = {
    async invalidateQueries() {
      invalidations += 1;
    },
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
      { queryKey: listKey, mode: "collection" },
      { schema: "public", table: "orders", eventType: "INSERT", new: { id: "ord-2", status: "open", amount: 25 }, old: {} },
    ),
  ).toBe(true);
  expect(cache.get(JSON.stringify(listKey))).toHaveLength(2);

  const bridge = bindRealtimeInvalidation({
    realtime: { channel: () => channel },
    queryClient,
    bindings: [
      {
        schema: "public",
        table: "orders",
        event: "*",
        patchQueries: [
          {
            queryKey: listKey,
            mode: "collection",
            matchesFilter: (row) => row.status === "open",
            fallbackToInvalidate: false,
          },
          {
            queryKey: singleKey,
            mode: "single",
            fallbackToInvalidate: false,
          },
        ],
      },
    ],
  });

  // Update ord-2 to closed -> removed from open-orders collection + updated in single detail cache
  listeners[0]!({
    schema: "public",
    table: "orders",
    eventType: "UPDATE",
    new: { id: "ord-2", status: "closed", amount: 25 },
    old: { id: "ord-2", status: "open" },
  });
  // Delete ord-1 -> removed from collection cache
  listeners[0]!({
    schema: "public",
    table: "orders",
    eventType: "DELETE",
    new: {},
    old: { id: "ord-1" },
  });

  await bridge.flush();
  expect(invalidations).toBe(0);
  expect(bridge.stats().invalidationsTriggered).toBe(0);
  expect(bridge.stats().patchesApplied).toBe(3);
  expect(cache.get(JSON.stringify(listKey))).toEqual([]);
  expect(cache.get(JSON.stringify(singleKey))).toEqual({ id: "ord-2", status: "closed", amount: 25 });
  await bridge.unsubscribe();
});
