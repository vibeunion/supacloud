import { afterEach, expect, test } from "bun:test";
import { derived, writable } from "svelte/store";
import { createQueryAdapter, type QueryOptionsResult } from "@supacloud/query";
import {
  createProcedureQueryClient,
  resolveProcedureDataState,
  useProcedureMutation,
  useProcedureQuery,
  type SvelteProcedureQueryState,
} from "./query";

const activeClients: Array<ReturnType<typeof createProcedureQueryClient>> = [];
afterEach(() => {
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

test("useProcedureQuery deduplicates concurrent mounts via staleTime, keeps previous data on reactive store transitions, and updates on useProcedureMutation tag invalidation", async () => {
  const queryClient = createProcedureQueryClient();
  activeClients.push(queryClient);

  let summaryCalls = 0;
  let extraCount = 0;
  let releaseSevenDayFetch: (() => void) | undefined;

  const summaryProc = Object.assign(
    async (input: { query: { range: "today" | "7d" } }) => {
      summaryCalls += 1;
      if (input.query.range === "7d") {
        await new Promise<void>((resolve) => {
          releaseSevenDayFetch = resolve;
        });
        return { range: "7d" as const, total: 700 + extraCount };
      }
      return { range: "today" as const, total: 100 + extraCount };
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

  const ingestProc = Object.assign(
    async (input: { body: { delta: number } }) => {
      extraCount += input.body.delta;
      return { accepted: true };
    },
    {
      __supacloudInput: undefined as { body: { delta: number } } | undefined,
      __supacloudProcedure: {
        key: "Stats.ingest",
        kind: "mutation" as const,
        method: "POST",
        path: "/stats/ingest",
        idempotency: "required" as const,
        invalidateTags: ["stats.summary"] as const,
      },
    },
  );

  const api = createQueryAdapter(
    {
      procedureClient: {
        stats: {
          summary: { query: summaryProc },
          ingest: { mutate: ingestProc },
        },
      },
    },
    { keyPrefix: ["proj-demo", "tenant-a", "user-1"], queryClient },
  );

  const rangeStore = writable<"today" | "7d">("today");
  const reactiveOptions = derived(
    rangeStore,
    ($range): QueryOptionsResult<{ range: "today" | "7d"; total: number }> =>
      api.stats.summary.queryOptions({ query: { range: $range } }),
  );

  const query = useProcedureQuery(reactiveOptions, {
    queryClient,
    staleTime: 25_000,
  });

  const history: Array<SvelteProcedureQueryState<{ range: "today" | "7d"; total: number }>> = [];
  const unsub = query.subscribe((state) => {
    history.push(state);
  });

  // Initial cold fetch maps to blocking loading state
  expect(history[0]?.initialLoading).toBe(true);
  expect(history[0]?.refreshing).toBe(false);
  expect(history[0]?.dataState).toEqual({
    blocking: "loading",
    refreshing: false,
    state: "loading",
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(query.getSnapshot().data).toEqual({ range: "today", total: 100 });
  expect(query.getSnapshot().dataState).toEqual({
    blocking: null,
    refreshing: false,
    state: null,
  });
  expect(summaryCalls).toBe(1);

  // Second widget mounting within staleTime shares cache with zero extra requests
  const siblingWidget = useProcedureQuery(
    api.stats.summary.queryOptions({ query: { range: "today" } }),
    { queryClient, staleTime: 25_000 },
  );
  const unsubSibling = siblingWidget.subscribe(() => {});
  expect(siblingWidget.getSnapshot().data).toEqual({ range: "today", total: 100 });
  expect(siblingWidget.getSnapshot().initialLoading).toBe(false);
  expect(summaryCalls).toBe(1);

  // Switching range today -> 7d keeps previous data and sets dataState.state === "refreshing" (never blocking "loading")
  rangeStore.set("7d");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const midSwitch = query.getSnapshot();
  expect(midSwitch.data).toEqual({ range: "today", total: 100 });
  expect(midSwitch.initialLoading).toBe(false);
  expect(midSwitch.refreshing).toBe(true);
  expect(midSwitch.dataState).toEqual({
    blocking: null,
    refreshing: true,
    state: "refreshing",
  });

  releaseSevenDayFetch?.();
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(query.getSnapshot().data).toEqual({ range: "7d", total: 700 });
  expect(query.getSnapshot().refreshing).toBe(false);

  // Mutation invalidates stats.summary tag -> silent background refresh without blocking skeleton
  rangeStore.set("today");
  await new Promise((resolve) => setTimeout(resolve, 15));
  const mutation = useProcedureMutation(api.stats.ingest.mutationOptions({ queryClient }), {
    queryClient,
  });
  const unsubMut = mutation.subscribe(() => {});
  await mutation.mutateAsync({
    input: { body: { delta: 15 } },
    execution: { idempotencyKey: "idem-stat-1" },
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(query.getSnapshot().data).toEqual({ range: "today", total: 115 });

  unsubMut();
  unsubSibling();
  unsub();
  mutation.destroy();
  siblingWidget.destroy();
  query.destroy();
});

test("resolveProcedureDataState maps structured 403 denials to forbidden and empty arrays to empty / filtered-empty", () => {
  expect(
    resolveProcedureDataState({
      data: undefined,
      loading: false,
      error: {
        status: 403,
        denyReason: "missing_role_capability",
        permission: "stats:read",
      },
    }),
  ).toEqual({
    blocking: "forbidden",
    refreshing: false,
    state: "forbidden",
  });

  expect(
    resolveProcedureDataState(
      {
        data: { items: [] },
        loading: true,
      },
      { hasActiveFilters: true },
    ),
  ).toEqual({
    blocking: "filtered-empty",
    refreshing: true,
    state: "filtered-empty",
  });
});
