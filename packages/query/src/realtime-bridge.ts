/**
 * Explicit declarative bridge between Realtime postgres_changes CDC events
 * and `@supacloud/query` cache invalidation, plus optimistic mutation helpers
 * for Durable Command procedures.
 */
import type { MutateProcedureAdapter, ProcedureMutateLike } from "./adapter.js";
import { invalidateByTags } from "./invalidation.js";
import type { QueryClientLike, QueryKey } from "./types.js";

export type RealtimePostgresEvent = "INSERT" | "UPDATE" | "DELETE" | "*";

export interface RealtimeChangePayloadLike<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly schema: string;
  readonly table: string;
  readonly eventType: "INSERT" | "UPDATE" | "DELETE" | string;
  readonly new: TRecord;
  readonly old: Partial<TRecord>;
  readonly commit_timestamp?: string;
}

export interface RealtimeChannelLike {
  on(
    type: "postgres_changes",
    filter: {
      event: RealtimePostgresEvent;
      schema: string;
      table?: string;
      filter?: string;
    },
    callback: (payload: RealtimeChangePayloadLike) => void,
  ): RealtimeChannelLike;
  subscribe(callback?: (status: string, err?: Error) => void): RealtimeChannelLike;
  unsubscribe(): Promise<unknown> | unknown;
}

export interface RealtimeClientLike {
  channel(topic: string): RealtimeChannelLike;
}

export interface RealtimeQueryPatchTarget {
  readonly queryKey: QueryKey;
  readonly mode: "collection" | "single";
  readonly primaryKey?: string;
  readonly matchesFilter?: (row: Record<string, unknown>) => boolean;
  readonly sort?: (a: Record<string, unknown>, b: Record<string, unknown>) => number;
  readonly fallbackToInvalidate?: boolean;
}

export interface RealtimeTableInvalidationBinding {
  readonly schema?: string;
  readonly table: string;
  readonly event?: RealtimePostgresEvent;
  readonly filter?: string;
  /** Static query tags to invalidate whenever a matching CDC event arrives. */
  readonly tags?: readonly string[];
  /** Optional record-scoped tag extractor (e.g. `orders:${payload.new.id}`). */
  readonly resolveTags?: (payload: RealtimeChangePayloadLike) => readonly string[];
  /** Fine-grained in-place row patch targets updated directly in QueryClient cache without refetching. */
  readonly patchQueries?: readonly RealtimeQueryPatchTarget[];
}

export interface BindRealtimeInvalidationOptions {
  readonly realtime: RealtimeClientLike;
  readonly queryClient: QueryClientLike;
  readonly keyPrefix?: QueryKey;
  readonly bindings: readonly RealtimeTableInvalidationBinding[];
  readonly channelName?: string;
  /** Debounce window in milliseconds to coalesce burst CDC notifications. Default: 25ms. */
  readonly debounceMs?: number;
  readonly onInvalidated?: (tags: readonly string[]) => void;
}

export interface RealtimeInvalidationBridge {
  unsubscribe(): Promise<void>;
  flush(): Promise<void>;
  stats(): {
    readonly eventsReceived: number;
    readonly invalidationsTriggered: number;
    readonly patchesApplied: number;
    readonly pendingTags: readonly string[];
  };
}

function resolvePrimaryKeyValue(row: Record<string, unknown> | undefined, pk: string): unknown {
  return row && pk in row ? row[pk] : undefined;
}

/**
 * Applies a single PostgreSQL Realtime CDC event directly into an existing
 * TanStack Query cache entry (`collection` array or `single` record) to prevent
 * full-query refetch storms on high-frequency updates. Returns `true` when applied.
 */
export function applyRealtimeRowPatch(
  queryClient: QueryClientLike,
  target: RealtimeQueryPatchTarget,
  payload: RealtimeChangePayloadLike,
): boolean {
  if (!queryClient.getQueryData || !queryClient.setQueryData) {
    return false;
  }
  const existing = queryClient.getQueryData(target.queryKey);
  if (existing === undefined) {
    return false;
  }

  const pk = target.primaryKey ?? "id";
  const event = String(payload.eventType).toUpperCase();
  const nextRow = payload.new;
  const oldRow = payload.old;
  const keyVal = resolvePrimaryKeyValue(nextRow, pk) ?? resolvePrimaryKeyValue(oldRow as Record<string, unknown>, pk);

  if (target.mode === "single") {
    if (existing !== null && typeof existing === "object" && !Array.isArray(existing)) {
      const currId = resolvePrimaryKeyValue(existing as Record<string, unknown>, pk);
      if (keyVal !== undefined && currId !== undefined && currId !== keyVal) {
        return false;
      }
    }
    if (event === "DELETE") {
      queryClient.setQueryData(target.queryKey, null);
      return true;
    }
    if (nextRow && typeof nextRow === "object") {
      queryClient.setQueryData(target.queryKey, {
        ...(existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {}),
        ...nextRow,
      });
      return true;
    }
    return false;
  }

  if (!Array.isArray(existing)) {
    return false;
  }

  const rows = existing as Array<Record<string, unknown>>;
  if (event === "DELETE") {
    if (keyVal === undefined) return false;
    const filtered = rows.filter((r) => resolvePrimaryKeyValue(r, pk) !== keyVal);
    queryClient.setQueryData(target.queryKey, filtered);
    return true;
  }

  if (!nextRow || typeof nextRow !== "object") {
    return false;
  }
  const matches = target.matchesFilter ? target.matchesFilter(nextRow) : true;
  const idx = keyVal !== undefined ? rows.findIndex((r) => resolvePrimaryKeyValue(r, pk) === keyVal) : -1;

  let nextList: Array<Record<string, unknown>>;
  if (idx >= 0) {
    if (!matches) {
      nextList = rows.filter((_, i) => i !== idx);
    } else {
      nextList = rows.map((r, i) => (i === idx ? { ...r, ...nextRow } : r));
    }
  } else if (matches) {
    nextList = [...rows, nextRow];
  } else {
    return true;
  }

  if (target.sort) {
    nextList = [...nextList].sort(target.sort);
  }
  queryClient.setQueryData(target.queryKey, nextList);
  return true;
}

/**
 * Subscribes a declared list of `(table, event, filter) -> tags` bindings onto
 * a Realtime channel and invalidates matching `@supacloud/query` entries.
 */
export function bindRealtimeInvalidation(
  options: BindRealtimeInvalidationOptions,
): RealtimeInvalidationBridge {
  if (!Array.isArray(options.bindings) || options.bindings.length === 0) {
    throw new TypeError("bindRealtimeInvalidation requires at least one table binding");
  }
  const debounceMs = options.debounceMs ?? 25;
  const channel = options.realtime.channel(options.channelName ?? "supacloud-query-invalidation");

  const pendingTags = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let eventsReceived = 0;
  let invalidationsTriggered = 0;
  let patchesApplied = 0;
  let closed = false;

  function unrefTimer(handle: ReturnType<typeof setTimeout>): void {
    if (handle !== null && typeof handle === "object" && "unref" in handle) {
      const fn = (handle as { unref?: () => void }).unref;
      if (typeof fn === "function") fn.call(handle);
    }
  }

  async function flush(): Promise<void> {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pendingTags.size === 0) return;
    const tags = [...pendingTags];
    pendingTags.clear();
    invalidationsTriggered += 1;
    await invalidateByTags(options.queryClient, tags, options.keyPrefix);
    options.onInvalidated?.(tags);
  }

  function enqueueTags(tags: readonly string[]): void {
    for (const tag of tags) {
      if (tag) pendingTags.add(tag);
    }
    if (pendingTags.size === 0 || closed) return;
    if (debounceMs <= 0) {
      void flush();
      return;
    }
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, debounceMs);
    unrefTimer(timer);
  }

  for (const binding of options.bindings) {
    channel.on(
      "postgres_changes",
      {
        event: binding.event ?? "*",
        schema: binding.schema ?? "public",
        table: binding.table,
        ...(binding.filter !== undefined ? { filter: binding.filter } : {}),
      },
      (payload) => {
        if (closed) return;
        eventsReceived += 1;
        let patchedAllTargets = Boolean(binding.patchQueries && binding.patchQueries.length > 0);
        if (binding.patchQueries && binding.patchQueries.length > 0) {
          for (const target of binding.patchQueries) {
            const patched = applyRealtimeRowPatch(options.queryClient, target, payload);
            if (patched) {
              patchesApplied += 1;
            } else if (target.fallbackToInvalidate !== false) {
              patchedAllTargets = false;
            }
          }
        }
        const dynamicTags = binding.resolveTags ? binding.resolveTags(payload) : [];
        const declaredTags = [...(binding.tags ?? []), ...dynamicTags];
        if (!patchedAllTargets || binding.patchQueries === undefined || binding.patchQueries.length === 0 || (binding.tags && binding.tags.length > 0 && !patchedAllTargets)) {
          enqueueTags(declaredTags);
        } else if (dynamicTags.length > 0 && !patchedAllTargets) {
          enqueueTags(declaredTags);
        }
      },
    );
  }

  channel.subscribe();

  return {
    async unsubscribe() {
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pendingTags.clear();
      await channel.unsubscribe();
    },
    flush,
    stats() {
      return {
        eventsReceived,
        invalidationsTriggered,
        patchesApplied,
        pendingTags: [...pendingTags],
      };
    },
  };
}

export interface OptimisticQueryUpdate<TVariables = unknown, TCache = unknown> {
  readonly queryKey: QueryKey;
  readonly updater: (current: TCache | undefined, variables: TVariables) => TCache;
}

export function defineOptimisticUpdate<TVariables, TCache>(
  queryKey: QueryKey,
  updater: (current: TCache | undefined, variables: TVariables) => TCache,
): OptimisticQueryUpdate<TVariables, unknown> {
  return {
    queryKey,
    updater: (current, variables) => updater(current as TCache | undefined, variables),
  };
}

export interface OptimisticMutationOptionsInput<
  P extends ProcedureMutateLike,
  TData,
  TVariables,
> {
  readonly queryClient: QueryClientLike;
  readonly invalidateTags?: readonly string[];
  readonly optimisticUpdates: (variables: TVariables) => readonly OptimisticQueryUpdate<TVariables, unknown>[];
  readonly onSuccess?: (data: TData, variables: TVariables, context: unknown) => unknown | Promise<unknown>;
  readonly onError?: (error: unknown, variables: TVariables, context: unknown) => unknown | Promise<unknown>;
  readonly meta?: Record<string, unknown>;
}

type MutateResult<P> = P extends (...args: never[]) => Promise<infer R> ? R : never;

/**
 * Enhances a `@supacloud/query` mutation adapter with deterministic optimistic
 * cache snapshots and automatic rollback on Command failure.
 */
export function createOptimisticMutationOptions<P extends ProcedureMutateLike>(
  adapter: MutateProcedureAdapter<P>,
  options: OptimisticMutationOptionsInput<
    P,
    MutateResult<P>,
    Parameters<ReturnType<MutateProcedureAdapter<P>["mutationOptions"]>["mutationFn"]>[0]
  >,
) {
  type TVariables = Parameters<ReturnType<MutateProcedureAdapter<P>["mutationOptions"]>["mutationFn"]>[0];
  type Snapshot = Array<{ queryKey: QueryKey; hadValue: boolean; previous: unknown }>;

  const base = adapter.mutationOptions({
    queryClient: options.queryClient,
    invalidateTags: options.invalidateTags,
    meta: options.meta,
    onSuccess: options.onSuccess,
  });

  return {
    ...base,
    onMutate: async (variables: TVariables): Promise<Snapshot> => {
      const updates = options.optimisticUpdates(variables);
      const snapshots: Snapshot = [];

      for (const item of updates) {
        await options.queryClient.cancelQueries?.({ queryKey: item.queryKey });
        const previous = options.queryClient.getQueryData?.(item.queryKey);
        snapshots.push({
          queryKey: item.queryKey,
          hadValue: previous !== undefined,
          previous,
        });
        options.queryClient.setQueryData?.(item.queryKey, (old: unknown) => item.updater(old, variables));
      }

      return snapshots;
    },
    onError: async (error: unknown, variables: TVariables, context: unknown) => {
      if (Array.isArray(context)) {
        for (const snap of context as Snapshot) {
          if (snap.hadValue) {
            options.queryClient.setQueryData?.(snap.queryKey, snap.previous);
          }
        }
      }
      await options.onError?.(error, variables, context);
    },
  };
}
