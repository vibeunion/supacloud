import type { KeyValueOutboxStorageDriver } from "@supacloud/query";
import type { KeyValueShapeStorageDriver } from "../shape-persistence.js";
import { resolveMiniProgramHost, type MiniProgramHostLike } from "./types.js";

export interface MiniProgramLockStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface MiniProgramLockCoordinator {
  exclusive<T>(name: string, task: () => T | Promise<T>): Promise<T>;
}

export interface MiniProgramStorageOptions {
  /** Mini-Program host (`wx` / `uni` / `Taro`). Auto-detected from `globalThis` when omitted. */
  host?: MiniProgramHostLike;
  /** Key prefix isolating SupaCloud auth/cache keys. Defaults to `"supacloud:"`. */
  keyPrefix?: string;
  /** Keep an in-memory mirror fallback if host storage throws quota/permission errors. Defaults to `true`. */
  memoryFallback?: boolean;
}

export interface MiniProgramStorageAdapter
  extends MiniProgramLockStorageLike,
    KeyValueShapeStorageDriver,
    KeyValueOutboxStorageDriver {
  readonly keyPrefix: string;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  removeItemAsync(key: string): Promise<void>;
  clearPrefix(): void;
}

/**
 * Storage adapter compatible with `@supabase/supabase-js` (`auth.storage`),
 * `@supacloud/contracts` (`CommandLockStorage`), `StorageShapePersistenceAdapter`,
 * and `@supacloud/query` (`createStorageOutboxStorage`).
 */
export function createMiniProgramStorage(
  options: MiniProgramStorageOptions = {},
): MiniProgramStorageAdapter {
  const host = resolveMiniProgramHost(options.host);
  const keyPrefix = options.keyPrefix ?? "supacloud:";
  const useMemoryFallback = options.memoryFallback !== false;
  const memory = new Map<string, string>();

  const scopedKey = (key: string): string => `${keyPrefix}${key}`;

  const getItem = (key: string): string | null => {
    const fullKey = scopedKey(key);
    if (typeof host.getStorageSync === "function") {
      try {
        const raw = host.getStorageSync(fullKey);
        if (raw === undefined || raw === null || raw === "") {
          return memory.get(fullKey) ?? null;
        }
        return typeof raw === "string" ? raw : JSON.stringify(raw);
      } catch {
        return useMemoryFallback ? (memory.get(fullKey) ?? null) : null;
      }
    }
    return memory.get(fullKey) ?? null;
  };

  const setItem = (key: string, value: string): void => {
    const fullKey = scopedKey(key);
    if (useMemoryFallback) {
      memory.set(fullKey, value);
    }
    if (typeof host.setStorageSync === "function") {
      try {
        host.setStorageSync(fullKey, value);
        return;
      } catch (err) {
        if (!useMemoryFallback) throw err;
      }
    } else if (typeof host.setStorage === "function") {
      host.setStorage({ key: fullKey, data: value });
    }
  };

  const removeItem = (key: string): void => {
    const fullKey = scopedKey(key);
    memory.delete(fullKey);
    if (typeof host.removeStorageSync === "function") {
      try {
        host.removeStorageSync(fullKey);
        return;
      } catch {
        // Ignore removal miss
      }
    } else if (typeof host.removeStorage === "function") {
      host.removeStorage({ key: fullKey });
    }
  };

  const getItemAsync = (key: string): Promise<string | null> => {
    const fullKey = scopedKey(key);
    if (typeof host.getStorage === "function") {
      return new Promise<string | null>((resolve) => {
        host.getStorage!({
          key: fullKey,
          success: (res) => {
            const raw = res?.data;
            if (raw === undefined || raw === null || raw === "") {
              resolve(memory.get(fullKey) ?? null);
              return;
            }
            resolve(typeof raw === "string" ? raw : JSON.stringify(raw));
          },
          fail: () => {
            resolve(memory.get(fullKey) ?? null);
          },
        });
      });
    }
    return Promise.resolve(getItem(key));
  };

  const setItemAsync = (key: string, value: string): Promise<void> => {
    const fullKey = scopedKey(key);
    if (useMemoryFallback) {
      memory.set(fullKey, value);
    }
    if (typeof host.setStorage === "function") {
      return new Promise<void>((resolve, reject) => {
        host.setStorage!({
          key: fullKey,
          data: value,
          success: () => resolve(),
          fail: (err) => {
            if (useMemoryFallback) {
              resolve();
            } else {
              reject(new Error(err?.errMsg || "Mini-Program setStorage failed"));
            }
          },
        });
      });
    }
    setItem(key, value);
    return Promise.resolve();
  };

  const removeItemAsync = (key: string): Promise<void> => {
    const fullKey = scopedKey(key);
    memory.delete(fullKey);
    if (typeof host.removeStorage === "function") {
      return new Promise<void>((resolve) => {
        host.removeStorage!({
          key: fullKey,
          success: () => resolve(),
          fail: () => resolve(),
        });
      });
    }
    removeItem(key);
    return Promise.resolve();
  };

  const clearPrefix = (): void => {
    for (const k of [...memory.keys()]) {
      if (k.startsWith(keyPrefix)) memory.delete(k);
    }
    if (typeof host.getStorageInfoSync === "function" && typeof host.removeStorageSync === "function") {
      try {
        const info = host.getStorageInfoSync();
        if (Array.isArray(info?.keys)) {
          for (const k of info.keys) {
            if (typeof k === "string" && k.startsWith(keyPrefix)) {
              host.removeStorageSync(k);
            }
          }
        }
      } catch {
        // Ignore storage enumeration failure
      }
    }
  };

  return {
    keyPrefix,
    getItem,
    setItem,
    removeItem,
    getItemAsync,
    setItemAsync,
    removeItemAsync,
    clearPrefix,
  };
}

export type SupabaseAuthLockFunc = <R>(
  name: string,
  acquireTimeout: number,
  fn: () => Promise<R>,
) => Promise<R>;

/**
 * Per-key FIFO async mutex coordinator for Mini-Program single-JS-VM runtimes.
 * Prevents concurrent `supabase.auth.getSession()` / FerrisKey refresh-token rotation
 * races without relying on `navigator.locks` or `localStorage` polling.
 */
export function createMiniProgramLockCoordinator(): MiniProgramLockCoordinator & {
  lock: SupabaseAuthLockFunc;
} {
  const queues = new Map<string, Promise<void>>();

  const acquire = async <R>(
    name: string,
    acquireTimeout: number,
    fn: () => R | Promise<R>,
  ): Promise<R> => {
    const prior = queues.get(name) ?? Promise.resolve();
    let releaseCurrent: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const nextChain = prior.then(() => gate, () => gate);
    queues.set(name, nextChain);

    try {
      if (acquireTimeout >= 0 && Number.isFinite(acquireTimeout) && acquireTimeout > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            prior,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`Mini-Program lock '${name}' timed out after ${acquireTimeout}ms`)),
                acquireTimeout,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      } else if (acquireTimeout === 0 && queues.get(name) !== nextChain) {
        await prior;
      } else {
        await prior;
      }
      return await fn();
    } finally {
      releaseCurrent();
      if (queues.get(name) === nextChain) {
        queues.delete(name);
      }
    }
  };

  return {
    exclusive<T>(name: string, task: () => T | Promise<T>): Promise<T> {
      return acquire(name, -1, task);
    },
    lock<R>(name: string, acquireTimeout: number, fn: () => Promise<R>): Promise<R> {
      return acquire(name, acquireTimeout, fn);
    },
  };
}

/**
 * Convenience `supabase-js` `auth.lock` implementation backed by {@link createMiniProgramLockCoordinator}.
 */
export function createMiniProgramLock(): SupabaseAuthLockFunc {
  return createMiniProgramLockCoordinator().lock;
}
