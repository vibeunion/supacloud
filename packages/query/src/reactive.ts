import {
  MutationObserver,
  QueryObserver,
  type MutationObserverResult,
  type QueryClient,
  type QueryObserverResult,
} from "@tanstack/query-core";
import type { MutationOptionsResult, QueryOptionsResult } from "./types.js";

export interface ProcedureQuerySnapshot<TData = unknown> {
  readonly data: TData | undefined;
  readonly error: unknown;
  readonly status: "pending" | "error" | "success";
  readonly isPending: boolean;
  readonly isFetching: boolean;
  readonly isError: boolean;
  readonly isSuccess: boolean;
}

export interface ProcedureQuerySubscription<TData = unknown> {
  subscribe(listener: (snapshot: ProcedureQuerySnapshot<TData>) => void): () => void;
  getSnapshot(): ProcedureQuerySnapshot<TData>;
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

function toQuerySnapshot<TData>(result: QueryObserverResult<TData, Error>): ProcedureQuerySnapshot<TData> {
  return Object.freeze({
    data: result.data,
    error: result.error,
    status: result.status,
    isPending: result.isPending,
    isFetching: result.isFetching,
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
): ProcedureQuerySubscription<TData> {
  const observer = new QueryObserver<TData, Error>(queryClient, {
    queryKey: options.queryKey,
    queryFn: ({ signal }) => options.queryFn({ signal }),
    meta: options.meta,
  });
  let current = toQuerySnapshot(observer.getCurrentResult());
  const listeners = new Set<(snapshot: ProcedureQuerySnapshot<TData>) => void>();
  let observerUnsub: (() => void) | null = null;
  let destroyed = false;

  const ensureObserved = () => {
    if (destroyed || observerUnsub) return;
    observerUnsub = observer.subscribe((result) => {
      current = toQuerySnapshot(result);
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
      return current;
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
