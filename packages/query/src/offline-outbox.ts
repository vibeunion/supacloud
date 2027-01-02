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

/**
 * Synchronous or asynchronous key-value storage driver compatible with
 * WeChat Mini-Program `createMiniProgramStorage()`, `AsyncStorage`, and Web `Storage`.
 */
export interface KeyValueOutboxStorageDriver {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

function generateUuidV4(): string {
  const cryptoObj = (
    globalThis as {
      crypto?: {
        randomUUID?: () => string;
        getRandomValues?: (buf: Uint8Array) => Uint8Array;
      };
    }
  ).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  let hex = "";
  for (let i = 0; i < 16; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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

/**
 * Key-value storage-backed offline mutation queue for Mini-Programs (`wx.getStorageSync` /
 * `createMiniProgramStorage`), React Native, and non-IndexedDB runtimes.
 * Serializes reads and writes per outbox instance to prevent concurrent overwrite races.
 */
export function createStorageOutboxStorage(options: {
  readonly storage: KeyValueOutboxStorageDriver;
  readonly storageKey?: string;
}): OfflineOutboxStorage {
  const key = options.storageKey?.trim() || "supacloud:offline_outbox:v1";
  let tail: Promise<void> = Promise.resolve();

  const runSerialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const readMap = async (): Promise<Map<string, OfflineCommandEntry>> => {
    const raw = await options.storage.getItem(key);
    const map = new Map<string, OfflineCommandEntry>();
    if (typeof raw !== "string" || !raw.trim()) return map;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as { id?: unknown }).id === "string" &&
            typeof (item as { command?: unknown }).command === "string"
          ) {
            const entry = item as OfflineCommandEntry;
            map.set(entry.id, { ...entry });
          }
        }
      }
    } catch {
      // Corrupt entry falls back cleanly to empty queue
    }
    return map;
  };

  const writeMap = async (map: Map<string, OfflineCommandEntry>): Promise<void> => {
    if (map.size === 0) {
      await options.storage.removeItem(key);
      return;
    }
    const ordered = [...map.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    await options.storage.setItem(key, JSON.stringify(ordered));
  };

  return {
    list() {
      return runSerialized(async () => {
        const map = await readMap();
        return [...map.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      });
    },
    put(entry) {
      return runSerialized(async () => {
        const map = await readMap();
        map.set(entry.id, { ...entry });
        await writeMap(map);
      });
    },
    delete(id) {
      return runSerialized(async () => {
        const map = await readMap();
        if (map.delete(id)) {
          await writeMap(map);
        }
      });
    },
    clear() {
      return runSerialized(async () => {
        await options.storage.removeItem(key);
      });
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
  /**
   * Custom connectivity recovery subscription hook for non-DOM runtimes
   * (for example WeChat Mini-Program `wx.onNetworkStatusChange` + `wx.onAppShow`).
   */
  readonly subscribeOnline?: (onOnline: () => void) => () => void;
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
      const idempotencyKey = input.idempotencyKey?.trim() || generateUuidV4();
      const existing = (await storage.list()).find(
        (item) => item.idempotencyKey === idempotencyKey && item.status !== "failed",
      );
      if (existing) {
        return existing as OfflineCommandEntry<typeof input.payload>;
      }
      const now = new Date().toISOString();
      const entry: OfflineCommandEntry<typeof input.payload> = {
        id: generateUuidV4(),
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
      const onOnline = () => {
        void this.flush();
      };
      if (typeof options.subscribeOnline === "function") {
        return options.subscribeOnline(onOnline);
      }
      const target = globalThis as {
        addEventListener?: (type: string, listener: () => void) => void;
        removeEventListener?: (type: string, listener: () => void) => void;
      };
      if (typeof target.addEventListener !== "function") {
        return () => {};
      }
      target.addEventListener("online", onOnline);
      return () => {
        target.removeEventListener?.("online", onOnline);
      };
    },
  };
}
