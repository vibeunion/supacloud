import { onDestroy } from "svelte";
import type { Readable } from "svelte/store";
import type { QueryClient } from "@tanstack/query-core";
import {
  createProcedureMutationController,
  createProcedureQueryClient,
  createProcedureQuerySubscription,
  getSharedProcedureQueryClient,
  resetSharedProcedureQueryClient,
  type MutationOptionsResult,
  type ProcedureMutationSnapshot,
  type ProcedureQueryRuntimeOptions,
  type ProcedureQuerySnapshot,
  type QueryOptionsResult,
} from "@supacloud/query";
import { parseAuthzDeniedPayload } from "./authz";

export {
  createProcedureQueryClient,
  getSharedProcedureQueryClient,
  resetSharedProcedureQueryClient,
  type ProcedureQueryRuntimeOptions,
};

export type ProcedureUiDataState =
  | "loading"
  | "refreshing"
  | "empty"
  | "filtered-empty"
  | "error"
  | "forbidden"
  | null;

export interface ProcedureDataStateView {
  /**
   * Blocking surface state (`"loading" | "empty" | "filtered-empty" | "error" | "forbidden" | null`).
   * Remains `null` during background revalidation (`refreshing === true`) whenever non-empty
   * `data` is already available, preventing dashboard cards from flashing back to skeletons.
   */
  readonly blocking: Exclude<ProcedureUiDataState, "refreshing">;
  /** True while background SWR or filter-transition revalidation is in flight with prior data retained. */
  readonly refreshing: boolean;
  /** Unified state token directly compatible with `<DataState state={...} />`. */
  readonly state: ProcedureUiDataState;
}

export interface ResolveProcedureDataStateOptions<TData = unknown> {
  readonly isEmpty?: ((data: TData) => boolean) | undefined;
  readonly hasActiveFilters?: boolean | (() => boolean) | undefined;
  readonly isForbidden?: ((error: unknown) => boolean) | undefined;
}

export interface ProcedureDataStateInput<TData = unknown> {
  readonly data: TData | undefined;
  readonly error?: unknown;
  readonly loading?: boolean | undefined;
  readonly initialLoading?: boolean | undefined;
  readonly refreshing?: boolean | undefined;
}

function defaultIsProcedureDataEmpty<TData>(data: TData): boolean {
  if (data === null || data === undefined) return true;
  if (Array.isArray(data)) return data.length === 0;
  if (typeof data === "object") {
    const rec = data as Record<string, unknown>;
    if (Array.isArray(rec["items"])) return rec["items"].length === 0;
    if (Array.isArray(rec["data"])) return rec["data"].length === 0;
  }
  return false;
}

function defaultIsProcedureForbiddenError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  const authz = parseAuthzDeniedPayload(error);
  if (authz !== null && authz.status === 403) {
    return true;
  }
  if (typeof error === "object") {
    const rec = error as Record<string, unknown>;
    if (rec["status"] === 403 || rec["statusCode"] === 403) return true;
    if (
      typeof rec["code"] === "string"
      && /FORBIDDEN|PERMISSION_DENIED|AUTHZ_DENIED/i.test(rec["code"])
    ) {
      return true;
    }
  }
  if (error instanceof Error && /\b403\b|forbidden/i.test(error.message)) {
    return true;
  }
  return false;
}

/**
 * Maps a procedure query state into a `<DataState>`-ready view model that strictly separates
 * first-load blocking skeletons (`blocking === "loading"`) from non-blocking background
 * refreshes (`blocking === null, refreshing === true, state === "refreshing"`).
 */
export function resolveProcedureDataState<TData>(
  input: ProcedureDataStateInput<TData>,
  options?: ResolveProcedureDataStateOptions<TData>,
): ProcedureDataStateView {
  const hasData = input.data !== undefined;
  const isInitial = input.initialLoading ?? Boolean(input.loading && !hasData);
  const isRefreshing = input.refreshing ?? Boolean(input.loading && hasData);

  if (!hasData) {
    if (isInitial) {
      return Object.freeze({ blocking: "loading", refreshing: false, state: "loading" });
    }
    if (input.error !== undefined && input.error !== null) {
      const checkForbidden = options?.isForbidden ?? defaultIsProcedureForbiddenError;
      const blocking = checkForbidden(input.error) ? "forbidden" : "error";
      return Object.freeze({ blocking, refreshing: false, state: blocking });
    }
    return Object.freeze({ blocking: null, refreshing: false, state: null });
  }

  const checkEmpty = options?.isEmpty ?? defaultIsProcedureDataEmpty;
  if (checkEmpty(input.data as TData)) {
    const activeFilters =
      typeof options?.hasActiveFilters === "function"
        ? options.hasActiveFilters()
        : Boolean(options?.hasActiveFilters);
    const emptyState = activeFilters ? "filtered-empty" : "empty";
    return Object.freeze({
      blocking: emptyState,
      refreshing: isRefreshing,
      state: emptyState,
    });
  }

  return Object.freeze({
    blocking: null,
    refreshing: isRefreshing,
    state: isRefreshing ? "refreshing" : null,
  });
}

export interface SvelteProcedureQueryState<TData = unknown> extends ProcedureQuerySnapshot<TData> {
  /** Alias of `isFetching` for ergonomic template checks. */
  readonly loading: boolean;
  /** True only while fetching with no prior or retained `data`. */
  readonly initialLoading: boolean;
  /** True while revalidating in the background with existing `data` still rendered. */
  readonly refreshing: boolean;
  /** True while `data` is retained from the previous query key via `keepPreviousData`. */
  readonly placeholderData: boolean;
  /** Derived `<DataState>` view model separating blocking states from `refreshing`. */
  readonly dataState: ProcedureDataStateView;
}

export interface SvelteProcedureQueryOptions<TData = unknown>
  extends ProcedureQueryRuntimeOptions<TData>,
    ResolveProcedureDataStateOptions<TData> {
  /**
   * Optional explicit `QueryClient`. Defaults to `getSharedProcedureQueryClient()` so
   * standalone Svelte 5 apps share cache and tag invalidation without a root Provider.
   */
  readonly queryClient?: QueryClient | undefined;
  /**
   * Automatically bind `onDestroy` cleanup when called during Svelte component initialization
   * (default: `true`). Safe outside components (no-op fallback; clean up via unsubscribe or `.destroy()`).
   */
  readonly autoDestroy?: boolean | undefined;
}

export interface SvelteProcedureQueryStore<TData = unknown>
  extends Readable<SvelteProcedureQueryState<TData>> {
  getSnapshot(): SvelteProcedureQueryState<TData>;
  setOptions(
    options: QueryOptionsResult<TData>,
    runtimeOptions?: ProcedureQueryRuntimeOptions<TData>,
  ): void;
  refresh(): Promise<void>;
  refetch(): Promise<void>;
  destroy(): void;
}

function isReadableQueryOptions<TData>(
  source: QueryOptionsResult<TData> | Readable<QueryOptionsResult<TData>>,
): source is Readable<QueryOptionsResult<TData>> {
  return (
    typeof source === "object"
    && source !== null
    && "subscribe" in source
    && typeof source.subscribe === "function"
  );
}

function tryBindComponentDestroy(cleanup: () => void, enabled: boolean): void {
  if (!enabled) return;
  try {
    onDestroy(cleanup);
  } catch {
    // Invoked outside Svelte component initialization (e.g. shared module store or unit test).
  }
}

/**
 * Zero-Provider Svelte 5 reactive query store backed by `@supacloud/query` and `@tanstack/query-core`.
 * Accepts either static `api.<module>.<proc>.queryOptions(...)` or a reactive `Readable<QueryOptionsResult<TData>>`
 * (such as `derived(...)` or Svelte 5 `toStore(() => ...)`), deduplicating concurrent calls, honoring `staleTime`,
 * retaining previous data across filter switches, and distinguishing `initialLoading` from `refreshing`.
 */
export function createSvelteProcedureQuery<TData>(
  source: QueryOptionsResult<TData> | Readable<QueryOptionsResult<TData>>,
  options?: SvelteProcedureQueryOptions<TData>,
): SvelteProcedureQueryStore<TData> {
  const client = options?.queryClient ?? getSharedProcedureQueryClient();
  const isReactiveSource = isReadableQueryOptions(source);

  let initialQueryOptions: QueryOptionsResult<TData> | undefined;
  let sourceUnsub: (() => void) | null = null;

  if (isReactiveSource) {
    const tempUnsub = source.subscribe((val) => {
      initialQueryOptions = val;
    });
    tempUnsub();
    if (initialQueryOptions === undefined) {
      throw new TypeError("Reactive query options store did not emit an initial QueryOptionsResult");
    }
  } else {
    initialQueryOptions = source;
  }

  const baseSub = createProcedureQuerySubscription(client, initialQueryOptions, options);
  let destroyed = false;
  let activeSubscriberCount = 0;

  const mapSnapshot = (snap: ProcedureQuerySnapshot<TData>): SvelteProcedureQueryState<TData> => {
    const dataState = resolveProcedureDataState(
      {
        data: snap.data,
        error: snap.error,
        loading: snap.isFetching,
        initialLoading: snap.isInitialLoading,
        refreshing: snap.isRefreshing,
      },
      options,
    );
    return Object.freeze({
      ...snap,
      loading: snap.isFetching,
      initialLoading: snap.isInitialLoading,
      refreshing: snap.isRefreshing,
      placeholderData: snap.isPlaceholderData,
      dataState,
    });
  };

  let latestState = mapSnapshot(baseSub.getSnapshot());

  const ensureSourceSubscribed = (): void => {
    if (!isReactiveSource || destroyed || sourceUnsub !== null) return;
    let firstEmission = true;
    sourceUnsub = source.subscribe((nextQueryOptions) => {
      if (firstEmission) {
        firstEmission = false;
        baseSub.updateOptions(nextQueryOptions);
        return;
      }
      baseSub.updateOptions(nextQueryOptions);
    });
  };

  const releaseSourceSubscriptionIfIdle = (): void => {
    if (activeSubscriberCount === 0 && sourceUnsub !== null) {
      sourceUnsub();
      sourceUnsub = null;
    }
  };

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    if (sourceUnsub !== null) {
      sourceUnsub();
      sourceUnsub = null;
    }
    baseSub.destroy();
  };

  tryBindComponentDestroy(destroy, options?.autoDestroy !== false);

  return {
    subscribe(listener) {
      if (destroyed) {
        listener(latestState);
        return () => {};
      }
      activeSubscriberCount += 1;
      ensureSourceSubscribed();
      const unsubBase = baseSub.subscribe((snap) => {
        latestState = mapSnapshot(snap);
        listener(latestState);
      });
      return () => {
        unsubBase();
        activeSubscriberCount = Math.max(0, activeSubscriberCount - 1);
        releaseSourceSubscriptionIfIdle();
      };
    },
    getSnapshot() {
      latestState = mapSnapshot(baseSub.getSnapshot());
      return latestState;
    },
    setOptions(nextOptions, nextRuntimeOptions) {
      if (destroyed) return;
      baseSub.updateOptions(nextOptions, nextRuntimeOptions);
      latestState = mapSnapshot(baseSub.getSnapshot());
    },
    async refresh() {
      await baseSub.refetch();
    },
    async refetch() {
      await baseSub.refetch();
    },
    destroy,
  };
}

/** Ergonomic hook alias for `createSvelteProcedureQuery`. */
export const useProcedureQuery = createSvelteProcedureQuery;

export interface SvelteProcedureMutationState<TData = unknown>
  extends ProcedureMutationSnapshot<TData> {
  /** Alias of `isPending` for ergonomic button loading bindings. */
  readonly loading: boolean;
}

export interface SvelteProcedureMutationConfig {
  readonly queryClient?: QueryClient | undefined;
  readonly autoDestroy?: boolean | undefined;
}

export interface SvelteProcedureMutationStore<TData = unknown, TVariables = unknown>
  extends Readable<SvelteProcedureMutationState<TData>> {
  getSnapshot(): SvelteProcedureMutationState<TData>;
  mutateAsync(variables: TVariables): Promise<TData>;
  reset(): void;
  destroy(): void;
}

/**
 * Zero-Provider Svelte 5 reactive mutation store preserving explicit `idempotencyKey`
 * enforcement and automatic `invalidateTags` revalidation on the shared `QueryClient`.
 */
export function createSvelteProcedureMutation<TData, TVariables>(
  mutationOptions: MutationOptionsResult<TData, TVariables>,
  config?: SvelteProcedureMutationConfig,
): SvelteProcedureMutationStore<TData, TVariables> {
  const client = config?.queryClient ?? getSharedProcedureQueryClient();
  const controller = createProcedureMutationController(client, mutationOptions);

  const mapSnapshot = (
    snap: ProcedureMutationSnapshot<TData>,
  ): SvelteProcedureMutationState<TData> =>
    Object.freeze({
      ...snap,
      loading: snap.isPending,
    });

  let latestState = mapSnapshot(controller.getSnapshot());

  const destroy = (): void => {
    controller.destroy();
  };

  tryBindComponentDestroy(destroy, config?.autoDestroy !== false);

  return {
    subscribe(listener) {
      return controller.subscribe((snap) => {
        latestState = mapSnapshot(snap);
        listener(latestState);
      });
    },
    getSnapshot() {
      latestState = mapSnapshot(controller.getSnapshot());
      return latestState;
    },
    async mutateAsync(variables) {
      return await controller.mutateAsync(variables);
    },
    reset() {
      controller.reset();
    },
    destroy,
  };
}

/** Ergonomic hook alias for `createSvelteProcedureMutation`. */
export const useProcedureMutation = createSvelteProcedureMutation;
