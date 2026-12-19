import {
  keepPreviousData as tanstackKeepPreviousData,
  MutationObserver,
  QueryClient,
  QueryObserver,
  type MutationObserverResult,
  type QueryClientConfig,
  type QueryObserverOptions,
  type QueryObserverResult,
} from "@tanstack/query-core";
import type { MutationOptionsResult, QueryKey, QueryOptionsResult } from "./types.js";

type NonFunctionData<T> = T extends (...args: never[]) => unknown ? never : T;

export interface ProcedureQueryRuntimeOptions<TData = unknown> {
  /** Duration in ms while cached query data remains fresh without background refetching. */
  readonly staleTime?: number | undefined;
  /** Garbage-collection retention time in ms for inactive cache entries. */
  readonly gcTime?: number | undefined;
  /**
   * Retain the previous resolved `data` when `updateOptions` transitions to a new
   * `queryKey` (for example switching time-range filters `today` -> `7d` -> `30d`),
   * surfacing `isRefreshing: true` instead of flashing back to an empty loading skeleton.
   * Defaults to `true`.
   */
  readonly keepPreviousData?: boolean | undefined;
  /** Pause automatic execution when `false` (default: `true`). */
  readonly enabled?: boolean | undefined;
  /** Synchronous seed data available before the first transport fetch settles. */
  readonly initialData?: NonFunctionData<TData> | (() => NonFunctionData<TData>) | undefined;
  /** Refetch automatically when the browser window regains focus (default: `false`). */
  readonly refetchOnWindowFocus?: boolean | "always" | undefined;
}

export interface ProcedureQuerySnapshot<TData = unknown> {
  readonly data: TData | undefined;
  readonly error: unknown;
  readonly status: "pending" | "error" | "success";
  readonly isPending: boolean;
  readonly isFetching: boolean;
  /** True only while fetching with no prior resolved or placeholder `data` (`isFetching && data === undefined`). */
  readonly isInitialLoading: boolean;
  /** True while revalidating in the background with existing `data` still rendered (`isFetching && data !== undefined`). */
  readonly isRefreshing: boolean;
  /** True while `data` is retained from the previous query key via `keepPreviousData`. */
  readonly isPlaceholderData: boolean;
  readonly isError: boolean;
  readonly isSuccess: boolean;
}

export interface ProcedureQuerySubscription<TData = unknown> {
  subscribe(listener: (snapshot: ProcedureQuerySnapshot<TData>) => void): () => void;
  getSnapshot(): ProcedureQuerySnapshot<TData>;
  updateOptions(
    options: QueryOptionsResult<TData>,
    runtimeOptions?: ProcedureQueryRuntimeOptions<TData>,
  ): void;
  refetch(): Promise<void>;
  destroy(): void;
}

export interface ProcedureMutationSnapshot<TData = unknown> {
  readonly data: TData | undefined;
  readonly error: unknown;
  readonly status: "idle" | "pending" | "error" | "success";
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly isSuccess: boolean;
}

export interface ProcedureMutationController<TData = unknown, TVariables = unknown> {
  subscribe(listener: (snapshot: ProcedureMutationSnapshot<TData>) => void): () => void;
  getSnapshot(): ProcedureMutationSnapshot<TData>;
  mutateAsync(variables: TVariables): Promise<TData>;
  reset(): void;
  destroy(): void;
}

let sharedBrowserQueryClient: QueryClient | null = null;

/**
 * Creates a `QueryClient` configured with deterministic SupaCloud procedure defaults
 * (`retry: false`, `refetchOnWindowFocus: false`), merged with optional caller overrides.
 */
export function createProcedureQueryClient(config?: QueryClientConfig): QueryClient {
  return new QueryClient({
    ...config,
    defaultOptions: {
      ...config?.defaultOptions,
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        ...config?.defaultOptions?.queries,
      },
      mutations: {
        retry: false,
        ...config?.defaultOptions?.mutations,
      },
    },
  });
}

/**
 * Returns a shared browser-scoped `QueryClient` for zero-Provider standalone apps.
 * During non-browser / SSR execution (`typeof window === "undefined"`), returns a fresh
 * isolated `QueryClient` per call so concurrent server renders never leak tenant cache state.
 */
export function getSharedProcedureQueryClient(): QueryClient {
  if (typeof window === "undefined") {
    return createProcedureQueryClient();
  }
  if (sharedBrowserQueryClient === null) {
    sharedBrowserQueryClient = createProcedureQueryClient();
  }
  return sharedBrowserQueryClient;
}

/**
 * Clears and resets the browser-shared `QueryClient` (for sign-out, tenant switch, or tests).
 */
export function resetSharedProcedureQueryClient(): void {
  if (sharedBrowserQueryClient !== null) {
    sharedBrowserQueryClient.clear();
    sharedBrowserQueryClient = null;
  }
}

function buildQueryObserverOptions<TData>(
  options: QueryOptionsResult<TData>,
  runtime?: ProcedureQueryRuntimeOptions<TData>,
): QueryObserverOptions<TData, Error, TData, TData, QueryKey> {
  const keepPrevious = runtime?.keepPreviousData !== false;
  return {
    queryKey: options.queryKey,
    queryFn: ({ signal }) => options.queryFn({ signal }),
    meta: options.meta,
    retry: false,
    refetchOnWindowFocus: runtime?.refetchOnWindowFocus ?? false,
    ...(keepPrevious ? { placeholderData: tanstackKeepPreviousData } : {}),
    ...(runtime?.staleTime !== undefined ? { staleTime: runtime.staleTime } : {}),
    ...(runtime?.gcTime !== undefined ? { gcTime: runtime.gcTime } : {}),
    ...(runtime?.enabled !== undefined ? { enabled: runtime.enabled } : {}),
    ...(runtime?.initialData !== undefined ? { initialData: runtime.initialData } : {}),
  };
}

function toQuerySnapshot<TData>(result: QueryObserverResult<TData, Error>): ProcedureQuerySnapshot<TData> {
  const hasData = result.data !== undefined;
  return Object.freeze({
    data: result.data,
    error: result.error,
    status: result.status,
    isPending: result.isPending,
    isFetching: result.isFetching,
    isInitialLoading: Boolean(result.isFetching && !hasData),
    isRefreshing: Boolean(result.isFetching && hasData),
    isPlaceholderData: Boolean(result.isPlaceholderData),
    isError: result.isError,
    isSuccess: result.isSuccess,
  });
}

function toMutationSnapshot<TData, TVariables>(
  result: MutationObserverResult<TData, Error, TVariables, unknown>,
): ProcedureMutationSnapshot<TData> {
  return Object.freeze({
    data: result.data,
    error: result.error,
    status: result.status,
    isPending: result.isPending,
    isError: result.isError,
    isSuccess: result.isSuccess,
  });
}

/**
 * Framework-agnostic reactive query subscription backed by `@tanstack/query-core`.
 * Implements the Svelte readable store `subscribe` contract synchronously while
 * also exposing `getSnapshot()` for React `useSyncExternalStore` and Vue `ref`.
 */
export function createProcedureQuerySubscription<TData>(
  queryClient: QueryClient,
  options: QueryOptionsResult<TData>,
  runtimeOptions?: ProcedureQueryRuntimeOptions<TData>,
): ProcedureQuerySubscription<TData> {
  let latestRuntime = runtimeOptions;
  const observer = new QueryObserver<TData, Error, TData, TData, QueryKey>(
    queryClient,
    buildQueryObserverOptions(options, latestRuntime),
  );
  let current = toQuerySnapshot(observer.getCurrentResult());
  const listeners = new Set<(snapshot: ProcedureQuerySnapshot<TData>) => void>();
  let observerUnsub: (() => void) | null = null;
  let destroyed = false;

  const notifyListeners = (next: ProcedureQuerySnapshot<TData>) => {
    current = next;
    for (const listener of [...listeners]) {
      listener(current);
    }
  };

  const ensureObserved = () => {
    if (destroyed || observerUnsub) return;
    observerUnsub = observer.subscribe((result) => {
      notifyListeners(toQuerySnapshot(result));
    });
  };

  return {
    subscribe(listener) {
      if (destroyed) {
        listener(current);
        return () => {};
      }
      listeners.add(listener);
      ensureObserved();
      current = toQuerySnapshot(observer.getCurrentResult());
      listener(current);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && observerUnsub) {
          observerUnsub();
          observerUnsub = null;
        }
      };
    },
    getSnapshot() {
      if (!destroyed && !observerUnsub) {
        current = toQuerySnapshot(observer.getCurrentResult());
      }
      return current;
    },
    updateOptions(nextOptions, nextRuntimeOptions) {
      if (destroyed) return;
      if (nextRuntimeOptions !== undefined) {
        latestRuntime = nextRuntimeOptions;
      }
      observer.setOptions(buildQueryObserverOptions(nextOptions, latestRuntime));
      const updated = toQuerySnapshot(observer.getCurrentResult());
      if (!observerUnsub) {
        current = updated;
      } else if (
        updated.data !== current.data
        || updated.status !== current.status
        || updated.isFetching !== current.isFetching
        || updated.isInitialLoading !== current.isInitialLoading
        || updated.isRefreshing !== current.isRefreshing
        || updated.isPlaceholderData !== current.isPlaceholderData
        || updated.error !== current.error
      ) {
        notifyListeners(updated);
      }
    },
    async refetch() {
      if (destroyed) return;
      await observer.refetch();
    },
    destroy() {
      destroyed = true;
      listeners.clear();
      if (observerUnsub) {
        observerUnsub();
        observerUnsub = null;
      }
      observer.destroy();
    },
  };
}

/**
 * Framework-agnostic reactive mutation controller backed by `@tanstack/query-core`
 * preserving automatic `invalidateTags` on success across React, Vue, and Svelte.
 */
export function createProcedureMutationController<TData, TVariables>(
  queryClient: QueryClient,
  options: MutationOptionsResult<TData, TVariables>,
): ProcedureMutationController<TData, TVariables> {
  const observer = new MutationObserver<TData, Error, TVariables, unknown>(queryClient, {
    mutationKey: [...options.mutationKey],
    mutationFn: (variables) => options.mutationFn(variables),
    retry: options.retry,
    meta: options.meta,
    onSuccess: (data, variables, context) => options.onSuccess(data, variables, context),
  });
  let current = toMutationSnapshot(observer.getCurrentResult());
  const listeners = new Set<(snapshot: ProcedureMutationSnapshot<TData>) => void>();
  let observerUnsub: (() => void) | null = null;
  let destroyed = false;

  const ensureObserved = () => {
    if (destroyed || observerUnsub) return;
    observerUnsub = observer.subscribe((result) => {
      current = toMutationSnapshot(result);
      for (const listener of [...listeners]) {
        listener(current);
      }
    });
  };

  return {
    subscribe(listener) {
      if (destroyed) {
        listener(current);
        return () => {};
      }
      listeners.add(listener);
      ensureObserved();
      current = toMutationSnapshot(observer.getCurrentResult());
      listener(current);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && observerUnsub) {
          observerUnsub();
          observerUnsub = null;
        }
      };
    },
    getSnapshot() {
      return current;
    },
    async mutateAsync(variables) {
      if (destroyed) throw new Error("Mutation controller is destroyed");
      ensureObserved();
      return await observer.mutate(variables);
    },
    reset() {
      if (destroyed) return;
      observer.reset();
    },
    destroy() {
      destroyed = true;
      listeners.clear();
      if (observerUnsub) {
        observerUnsub();
        observerUnsub = null;
      }
    },
  };
}
