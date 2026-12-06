export type OfflineCommandStatus = "pending" | "syncing" | "failed";

export interface OfflineCommandEntry<TPayload = unknown> {
  readonly id: string;
  readonly command: string;
  readonly payload: TPayload;
  readonly idempotencyKey: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly status: OfflineCommandStatus;
  readonly lastError?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OfflineOutboxStorage {
  list(): Promise<OfflineCommandEntry[]>;
  put(entry: OfflineCommandEntry): Promise<void>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
}

export function createMemoryOutboxStorage(): OfflineOutboxStorage {
  const entries = new Map<string, OfflineCommandEntry>();
  return {
    async list() {
      return [...entries.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async put(entry) {
      entries.set(entry.id, { ...entry });
    },
    async delete(id) {
      entries.delete(id);
    },
    async clear() {
      entries.clear();
    },
  };
}

interface IndexedDbRequestLike<T = unknown> {
  result: T;
  error: DOMException | null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}

interface IndexedDbTransactionLike {
  objectStore(name: string): {
    getAll(): IndexedDbRequestLike<OfflineCommandEntry[]>;
    put(value: OfflineCommandEntry): IndexedDbRequestLike<unknown>;
    delete(key: string): IndexedDbRequestLike<unknown>;
    clear(): IndexedDbRequestLike<unknown>;
  };
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
}

interface IndexedDbDatabaseLike {
  objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options: { keyPath: string }): unknown;
  transaction(storeName: string, mode: "readonly" | "readwrite"): IndexedDbTransactionLike;
}

/**
 * Browser IndexedDB-backed offline mutation queue (gracefully falls back to
 * in-memory storage in headless tests or non-IDB runtimes).
 */
export function createIndexedDbOutboxStorage(
  options: { readonly dbName?: string; readonly storeName?: string } = {},
): OfflineOutboxStorage {
  const globalIdb = (globalThis as { indexedDB?: { open(name: string, version?: number): IndexedDbRequestLike<IndexedDbDatabaseLike> & { onupgradeneeded?: (() => void) | null } } }).indexedDB;
  if (!globalIdb) {
    return createMemoryOutboxStorage();
  }
  const dbName = options.dbName ?? "supacloud_offline_outbox";
  const storeName = options.storeName ?? "commands";

  const openDb = (): Promise<IndexedDbDatabaseLike> =>
    new Promise((resolve, reject) => {
      const req = globalIdb.open(dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB offline outbox"));
    });

  return {
    async list() {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => {
          const rows = Array.isArray(req.result) ? req.result : [];
          resolve([...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
        };
        req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
      });
    },
    async put(entry) {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).put({ ...entry });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(new Error("IndexedDB write failed"));
      });
    },
    async delete(id) {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(new Error("IndexedDB delete failed"));
      });
    },
    async clear() {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(new Error("IndexedDB clear failed"));
      });
    },
  };
}

export interface OfflineOutboxFlushResult {
  readonly flushed: number;
  readonly failed: number;
  readonly remaining: number;
}

export interface OfflineCommandOutboxOptions {
  readonly storage?: OfflineOutboxStorage;
  readonly execute: (entry: OfflineCommandEntry) => Promise<unknown>;
  readonly isRetryableError?: (error: unknown) => boolean;
  readonly defaultMaxAttempts?: number;
  readonly onFlushedEntry?: (entry: OfflineCommandEntry, result: unknown) => void | Promise<void>;
}

export interface OfflineCommandOutbox {
  enqueue<TPayload>(input: {
    readonly command: string;
    readonly payload: TPayload;
    readonly idempotencyKey?: string;
    readonly maxAttempts?: number;
  }): Promise<OfflineCommandEntry<TPayload>>;
  list(): Promise<OfflineCommandEntry[]>;
  flush(): Promise<OfflineOutboxFlushResult>;
  startOnlineSync(): () => void;
}

function defaultIsRetryableError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return false;
    }
  }
  return true;
}

/**
 * Durable Command offline mutation queue keyed by deterministic `idempotencyKey`.
 * Safely replays queued mutations when connectivity returns without duplicating server writes.
 */
export function createOfflineCommandOutbox(options: OfflineCommandOutboxOptions): OfflineCommandOutbox {
  const storage = options.storage ?? createIndexedDbOutboxStorage();
  const isRetryable = options.isRetryableError ?? defaultIsRetryableError;
  const defaultMaxAttempts = Math.max(1, options.defaultMaxAttempts ?? 5);
  let flushing: Promise<OfflineOutboxFlushResult> | null = null;

  async function runFlush(): Promise<OfflineOutboxFlushResult> {
    const entries = await storage.list();
    let flushed = 0;
    let failed = 0;

    for (const entry of entries) {
      if (entry.status === "failed") continue;
      const attempting: OfflineCommandEntry = {
        ...entry,
        status: "syncing",
        updatedAt: new Date().toISOString(),
      };
      await storage.put(attempting);
      try {
        const result = await options.execute(attempting);
        await storage.delete(entry.id);
        await options.onFlushedEntry?.(attempting, result);
        flushed += 1;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const attempts = entry.attempts + 1;
        const canRetry = isRetryable(error) && attempts < entry.maxAttempts;
        await storage.put({
          ...entry,
          attempts,
          status: canRetry ? "pending" : "failed",
          lastError: msg,
          updatedAt: new Date().toISOString(),
        });
        if (!canRetry) failed += 1;
      }
    }

    const remainingList = await storage.list();
    return {
      flushed,
      failed,
      remaining: remainingList.length,
    };
  }

  return {
    async enqueue(input) {
      const idempotencyKey = input.idempotencyKey?.trim() || crypto.randomUUID();
      const existing = (await storage.list()).find(
        (item) => item.idempotencyKey === idempotencyKey && item.status !== "failed",
      );
      if (existing) {
        return existing as OfflineCommandEntry<typeof input.payload>;
      }
      const now = new Date().toISOString();
      const entry: OfflineCommandEntry<typeof input.payload> = {
        id: crypto.randomUUID(),
        command: input.command,
        payload: input.payload,
        idempotencyKey,
        attempts: 0,
        maxAttempts: Math.max(1, input.maxAttempts ?? defaultMaxAttempts),
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };
      await storage.put(entry);
      return entry;
    },

    list() {
      return storage.list();
    },

    flush() {
      if (flushing) return flushing;
      flushing = runFlush().finally(() => {
        flushing = null;
      });
      return flushing;
    },

    startOnlineSync() {
      const target = globalThis as {
        addEventListener?: (type: string, listener: () => void) => void;
        removeEventListener?: (type: string, listener: () => void) => void;
      };
      if (typeof target.addEventListener !== "function") {
        return () => {};
      }
      const onOnline = () => {
        void this.flush();
      };
      target.addEventListener("online", onOnline);
      return () => {
        target.removeEventListener?.("online", onOnline);
      };
    },
  };
}
