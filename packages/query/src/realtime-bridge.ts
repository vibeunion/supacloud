/**
 * Explicit declarative bridge between Realtime row-free `table_invalidated`
 * Broadcast ticks (emitted from native PostgreSQL `pgoutput` streaming) and
 * `@supacloud/query` cache invalidation, plus pure cache row-patch and
 * optimistic mutation helpers for Durable Command procedures.
 */
import type { MutateProcedureAdapter, ProcedureMutateLike } from "./adapter.js";
import { invalidateByTags } from "./invalidation.js";
import type { QueryClientLike, QueryKey } from "./types.js";

export type RealtimePostgresEvent = "INSERT" | "UPDATE" | "DELETE" | "*";

export interface RealtimeTableInvalidationTick {
  readonly schema: string;
  readonly table: string;
  readonly op: "INSERT" | "UPDATE" | "DELETE" | string;
  readonly lsn?: string;
  readonly commit_ts_ms?: number;
}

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
    type: "broadcast",
    filter: { event: string },
    callback: (envelope: unknown) => void,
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
  /** Static query tags to invalidate whenever a matching invalidation tick arrives. */
  readonly tags?: readonly string[];
  /** Optional dynamic tag extractor scoped by the invalidation tick. */
  readonly resolveTags?: (tick: RealtimeTableInvalidationTick) => readonly string[];
}

export interface BindRealtimeInvalidationOptions {
  readonly realtime: RealtimeClientLike;
  readonly queryClient: QueryClientLike;
  readonly keyPrefix?: QueryKey;
  readonly bindings: readonly RealtimeTableInvalidationBinding[];
  readonly channelName?: string;
  /** Debounce window in milliseconds to coalesce burst invalidation ticks. Default: 25ms. */
  readonly debounceMs?: number;
  readonly onInvalidated?: (
    tags: readonly string[],
    meta: { readonly lsn: string | null },
  ) => void;
}

export interface RealtimeInvalidationBridge {
  unsubscribe(): Promise<void>;
  flush(): Promise<void>;
  latestLsn(): string | null;
  stats(): {
    readonly eventsReceived: number;
    readonly invalidationsTriggered: number;
    readonly latestLsn: string | null;
    readonly pendingTags: readonly string[];
  };
}

function parsePgLsn(raw: string): bigint | null {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const hiHex = trimmed.slice(0, slash);
  const loHex = trimmed.slice(slash + 1);
  if (!/^[0-9a-fA-F]{1,8}$/.test(hiHex) || !/^[0-9a-fA-F]{1,8}$/.test(loHex)) {
    return null;
  }
  return (BigInt("0x" + hiHex) << 32n) | BigInt("0x" + loHex);
}

/** Compares two PostgreSQL WAL LSN strings (`HI/LO` hex). Returns 0 if either is invalid. */
export function comparePgLsn(a: string, b: string): number {
  const pa = parsePgLsn(a);
  const pb = parsePgLsn(b);
  if (pa === null || pb === null) return 0;
  return pa < pb ? -1 : pa > pb ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseInvalidationTick(raw: unknown): RealtimeTableInvalidationTick | null {
  if (!isRecord(raw)) return null;
  const candidate = isRecord(raw.payload) ? raw.payload : raw;
  const schema = candidate.schema;
  const table = candidate.table;
  const op = candidate.op;
  if (typeof schema !== "string" || !schema || typeof table !== "string" || !table) {
    return null;
  }
  if (typeof op !== "string" || !op) return null;
  const lsn = typeof candidate.lsn === "string" && candidate.lsn.trim() ? candidate.lsn.trim() : undefined;
  const commitTsMs = typeof candidate.commit_ts_ms === "number" && Number.isFinite(candidate.commit_ts_ms)
    ? candidate.commit_ts_ms
    : undefined;
  return {
    schema,
    table,
    op: op.toUpperCase(),
    ...(lsn !== undefined ? { lsn } : {}),
    ...(commitTsMs !== undefined ? { commit_ts_ms: commitTsMs } : {}),
  };
}

function resolvePrimaryKeyValue(row: Record<string, unknown> | undefined, pk: string): unknown {
  return row && pk in row ? row[pk] : undefined;
}

/**
 * Pure cache helper that applies a row-level delta (for example from a Shape
 * stream or Command response) directly into an existing TanStack Query cache
 * entry (`collection` array or `single` record). Returns `true` when applied.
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
 * Subscribes a declared list of `(schema, table, op) -> tags` bindings onto
 * a single `table_invalidated` Broadcast channel, invalidates matching
 * `@supacloud/query` entries, and tracks the highest causal WAL LSN.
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
  let highestLsn: string | null = null;
  let closed = false;

  function unrefTimer(handle: ReturnType<typeof setTimeout>): void {
    if (handle !== null && typeof handle === "object" && "unref" in handle) {
      const fn = (handle as { unref?: () => void }).unref;
      if (typeof fn === "function") fn.call(handle);
    }
  }

  function advanceLsn(lsn: string | undefined): void {
    if (!lsn || parsePgLsn(lsn) === null) return;
    if (highestLsn === null || comparePgLsn(lsn, highestLsn) > 0) {
      highestLsn = lsn;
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
    options.onInvalidated?.(tags, { lsn: highestLsn });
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

  channel.on("broadcast", { event: "table_invalidated" }, (raw) => {
    if (closed) return;
    const tick = parseInvalidationTick(raw);
    if (!tick) return;
    advanceLsn(tick.lsn);
    const matchedTags: string[] = [];
    let matchedAny = false;
    for (const binding of options.bindings) {
      const expectedSchema = binding.schema ?? "public";
      const expectedEvent = binding.event ?? "*";
      if (expectedSchema !== "*" && expectedSchema !== tick.schema) continue;
      if (binding.table !== "*" && binding.table !== tick.table) continue;
      if (expectedEvent !== "*" && expectedEvent !== tick.op) continue;
      matchedAny = true;
      if (binding.tags) matchedTags.push(...binding.tags);
      if (binding.resolveTags) matchedTags.push(...binding.resolveTags(tick));
    }
    if (!matchedAny) return;
    eventsReceived += 1;
    enqueueTags(matchedTags);
  });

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
    latestLsn() {
      return highestLsn;
    },
    stats() {
      return {
        eventsReceived,
        invalidationsTriggered,
        latestLsn: highestLsn,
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
