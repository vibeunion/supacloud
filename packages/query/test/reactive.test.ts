import { afterEach, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/query-core";
import {
  createProcedureMutationController,
  createProcedureQueryClient,
  createProcedureQuerySubscription,
  createQueryAdapter,
  getSharedProcedureQueryClient,
  resetSharedProcedureQueryClient,
} from "../src/index.js";

const clients: QueryClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.clear();
  resetSharedProcedureQueryClient();
});

test("createProcedureQuerySubscription & createProcedureMutationController work across React/Vue/Svelte store contracts and invalidate tags", async () => {
  const queryClient = createProcedureQueryClient();
  clients.push(queryClient);

  const items: Array<{ id: string; title: string }> = [{ id: "1", title: "Alpha" }];
  const listQuery = Object.assign(
    async () => [...items],
    {
      __supacloudInput: undefined as Record<string, never> | undefined,
      __supacloudProcedure: {
        key: "Items.list",
        kind: "query" as const,
        method: "GET",
        path: "/items",
        idempotency: "none" as const,
        tags: ["items.list"] as const,
      },
    },
  );
  const createMutate = Object.assign(
    async (input: { body: { id: string; title: string } }) => {
      const next = { id: input.body.id, title: input.body.title };
      items.push(next);
      return next;
    },
    {
      __supacloudInput: undefined as { body: { id: string; title: string } } | undefined,
      __supacloudProcedure: {
        key: "Items.create",
        kind: "mutation" as const,
        method: "POST",
        path: "/items",
        idempotency: "required" as const,
        invalidateTags: ["items.list"] as const,
      },
    },
  );

  const api = createQueryAdapter(
    { procedureClient: { items: { list: { query: listQuery }, create: { mutate: createMutate } } } },
    { keyPrefix: ["tenant-1", "user-1"], queryClient },
  );

  const sub = createProcedureQuerySubscription(queryClient, api.items.list.queryOptions({}));
  const seenSnapshots: Array<{
    data: Array<{ id: string; title: string }> | undefined;
    isInitialLoading: boolean;
    isRefreshing: boolean;
  }> = [];
  // Svelte contract: subscribe invokes callback synchronously on registration.
  const unsubscribe = sub.subscribe((snap) => {
    seenSnapshots.push({
      data: snap.data,
      isInitialLoading: snap.isInitialLoading,
      isRefreshing: snap.isRefreshing,
    });
  });
  expect(seenSnapshots.length).toBeGreaterThanOrEqual(1);
  expect(seenSnapshots[0]?.isInitialLoading).toBe(true);
  expect(seenSnapshots[0]?.isRefreshing).toBe(false);

  await new Promise((r) => setTimeout(r, 30));
  expect(sub.getSnapshot().isSuccess).toBe(true);
  expect(sub.getSnapshot().isInitialLoading).toBe(false);
  expect(sub.getSnapshot().isRefreshing).toBe(false);
  expect(sub.getSnapshot().data).toEqual([{ id: "1", title: "Alpha" }]);

  const mut = createProcedureMutationController(queryClient, api.items.create.mutationOptions({ queryClient }));
  const mutStates: string[] = [];
  const unsubMut = mut.subscribe((snap) => { mutStates.push(snap.status); });
  expect(mutStates[0]).toBe("idle");

  const created = await mut.mutateAsync({
    input: { body: { id: "2", title: "Beta" } },
    execution: { idempotencyKey: "k-1" },
  });
  expect(created).toEqual({ id: "2", title: "Beta" });
  expect(mut.getSnapshot().isSuccess).toBe(true);

  await new Promise((r) => setTimeout(r, 30));
  expect(sub.getSnapshot().data).toEqual([
    { id: "1", title: "Alpha" },
    { id: "2", title: "Beta" },
  ]);
  // Once initial data resolved, tag invalidation refetch kept existing data so isInitialLoading never turned true again
  const firstResolvedIndex = seenSnapshots.findIndex((s) => s.data !== undefined);
  expect(firstResolvedIndex).toBeGreaterThanOrEqual(0);
  expect(seenSnapshots.slice(firstResolvedIndex).some((s) => s.isInitialLoading)).toBe(false);
  expect(seenSnapshots.slice(firstResolvedIndex).some((s) => s.isRefreshing)).toBe(true);

  unsubMut();
  unsubscribe();
  mut.destroy();
  sub.destroy();
});

test("createProcedureQuerySubscription supports staleTime deduplication, updateOptions keepPreviousData, and SSR-safe getSharedProcedureQueryClient", async () => {
  // Without global window (SSR), getSharedProcedureQueryClient returns isolated instances per call
  const ssrA = getSharedProcedureQueryClient();
  const ssrB = getSharedProcedureQueryClient();
  clients.push(ssrA, ssrB);
  expect(ssrA).not.toBe(ssrB);

  const queryClient = createProcedureQueryClient();
  clients.push(queryClient);

  let networkCalls = 0;
  let releaseRange7d: (() => void) | undefined;
  const statsQuery = Object.assign(
    async (input: { query: { range: "today" | "7d" } }) => {
      networkCalls += 1;
      if (input.query.range === "7d") {
        await new Promise<void>((resolve) => {
          releaseRange7d = resolve;
        });
        return { range: "7d" as const, total: 700 };
      }
      return { range: "today" as const, total: 100 };
    },
    {
      __supacloudInput: undefined as { query: { range: "today" | "7d" } } | undefined,
      __supacloudProcedure: {
        key: "Stats.summary",
        kind: "query" as const,
        method: "GET",
        path: "/stats/summary",
        idempotency: "none" as const,
        tags: ["stats.summary"] as const,
      },
    },
  );

  const api = createQueryAdapter(
    { procedureClient: { stats: { summary: { query: statsQuery } } } },
    { keyPrefix: ["proj-1", "tenant-1", "actor-1"], queryClient },
  );

  const first = createProcedureQuerySubscription(
    queryClient,
    api.stats.summary.queryOptions({ query: { range: "today" } }),
    { staleTime: 30_000 },
  );
  const unsubFirst = first.subscribe(() => {});
  await new Promise((r) => setTimeout(r, 20));
  expect(first.getSnapshot().data).toEqual({ range: "today", total: 100 });
  expect(networkCalls).toBe(1);

  // Second subscriber within staleTime (30s) reuses fresh cache without issuing a duplicate request
  const second = createProcedureQuerySubscription(
    queryClient,
    api.stats.summary.queryOptions({ query: { range: "today" } }),
    { staleTime: 30_000 },
  );
  const unsubSecond = second.subscribe(() => {});
  expect(second.getSnapshot().data).toEqual({ range: "today", total: 100 });
  expect(second.getSnapshot().isInitialLoading).toBe(false);
  expect(networkCalls).toBe(1);

  // Switching queryKey via updateOptions retains previous data with isRefreshing=true, isInitialLoading=false
  first.updateOptions(api.stats.summary.queryOptions({ query: { range: "7d" } }), {
    staleTime: 30_000,
  });
  await new Promise((r) => setTimeout(r, 10));
  const midTransition = first.getSnapshot();
  expect(midTransition.data).toEqual({ range: "today", total: 100 });
  expect(midTransition.isPlaceholderData).toBe(true);
  expect(midTransition.isInitialLoading).toBe(false);
  expect(midTransition.isRefreshing).toBe(true);

  releaseRange7d?.();
  await new Promise((r) => setTimeout(r, 20));
  const settledTransition = first.getSnapshot();
  expect(settledTransition.data).toEqual({ range: "7d", total: 700 });
  expect(settledTransition.isPlaceholderData).toBe(false);
  expect(settledTransition.isRefreshing).toBe(false);
  expect(networkCalls).toBe(2);

  unsubFirst();
  unsubSecond();
  first.destroy();
  second.destroy();
});
