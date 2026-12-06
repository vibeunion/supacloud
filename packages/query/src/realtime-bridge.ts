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

export interface RealtimeTableInvalidationBinding {
  readonly schema?: string;
  readonly table: string;
  readonly event?: RealtimePostgresEvent;
  readonly filter?: string;
  /** Static query tags to invalidate whenever a matching CDC event arrives. */
  readonly tags: readonly string[];
  /** Optional record-scoped tag extractor (e.g. `orders:${payload.new.id}`). */
  readonly resolveTags?: (payload: RealtimeChangePayloadLike) => readonly string[];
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
    readonly pendingTags: readonly string[];
  };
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
        const dynamicTags = binding.resolveTags ? binding.resolveTags(payload) : [];
        enqueueTags([...binding.tags, ...dynamicTags]);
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
        options.queryClient.setQueryData?.(item.queryKey, (old) => item.updater(old, variables));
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
