import type { ShapeChangeEvent, ShapeSnapshotRow } from "./sync.js";

const PG_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const SNAPSHOT_UNNEST_BATCH_SIZE = 1000;

export interface PersistedShapeCacheState<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  shapeKey: string;
  offset: number;
  lsn: string | null;
  rlsRole: string | null;
  rows: Array<ShapeSnapshotRow<TRecord>>;
}

export interface ShapePersistenceAdapter<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  load(shapeKey: string): Promise<PersistedShapeCacheState<TRecord> | null>;
  replaceSnapshot(state: PersistedShapeCacheState<TRecord>): Promise<void>;
  applyDelta(input: {
    shapeKey: string;
    change: ShapeChangeEvent<TRecord>;
    offset: number;
    lsn: string | null;
    rlsRole: string | null;
  }): Promise<void>;
  saveCheckpoint(input: {
    shapeKey: string;
    offset: number;
    lsn: string | null;
    rlsRole: string | null;
  }): Promise<void>;
  clear(shapeKey: string): Promise<void>;
}

export interface PostgresQueryResult<TRow = Record<string, unknown>> {
  rows: TRow[];
}

export interface PostgresQueryable {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<PostgresQueryResult<TRow>>;
  exec?(sql: string): Promise<unknown>;
}

export interface PostgresShapeDriver extends PostgresQueryable {
  transaction?<T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T>;
}

export interface PostgresShapePersistenceOptions {
  /**
   * Target PostgreSQL / PGlite schema storing `shape_meta` and `shape_rows`.
   * Defaults to `"supacloud_sync"`.
   */
  schemaName?: string;
}

function assertPgIdentifier(raw: string, label: string): string {
  const clean = raw.trim();
  if (!PG_IDENTIFIER_RE.test(clean)) {
    throw new Error(`Invalid PostgreSQL identifier for ${label}: '${raw}'`);
  }
  return clean;
}

function quotePgIdent(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

function normalizeRecordObject<TRecord extends Record<string, unknown>>(
  raw: unknown,
): TRecord {
  if (typeof raw === "string") {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as TRecord;
    }
    return {} as TRecord;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as TRecord;
  }
  return {} as TRecord;
}

/**
 * First-class PostgreSQL / PGlite persistence adapter for {@link SupaCloudShapeStore}.
 *
 * Designed for SupaCloud's end-to-end PostgreSQL architecture: works seamlessly with
 * embedded WASM `@electric-sql/pglite` in the browser or desktop, `@supacloud/lite`
 * `Database` / `DbEngine`, and server-side PostgreSQL 18+ drivers (`pg`, custom pools).
 */
export class PostgresShapePersistenceAdapter<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> implements ShapePersistenceAdapter<TRecord>
{
  private readonly schemaIdent: string;
  private schemaReady: Promise<void> | null = null;
  private txTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly driver: PostgresShapeDriver,
    options: PostgresShapePersistenceOptions = {},
  ) {
    const schemaName = assertPgIdentifier(options.schemaName ?? "supacloud_sync", "schemaName");
    this.schemaIdent = quotePgIdent(schemaName);
  }

  async ensureSchema(): Promise<void> {
    if (this.schemaReady) return this.schemaReady;
    const statements = [
      `CREATE SCHEMA IF NOT EXISTS ${this.schemaIdent}`,
      `CREATE TABLE IF NOT EXISTS ${this.schemaIdent}.shape_meta (
        shape_key text PRIMARY KEY,
        last_offset bigint NOT NULL DEFAULT 0,
        last_lsn text,
        rls_role text,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`,
      `CREATE TABLE IF NOT EXISTS ${this.schemaIdent}.shape_rows (
        shape_key text NOT NULL,
        row_key text NOT NULL,
        row_ord integer NOT NULL DEFAULT 0,
        record jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (shape_key, row_key)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_supacloud_sync_shape_rows_ord
       ON ${this.schemaIdent}.shape_rows (shape_key, row_ord ASC, row_key ASC)`,
    ];

    this.schemaReady = (async () => {
      if (typeof this.driver.exec === "function") {
        await this.driver.exec(`${statements.join(";\n")};`);
        return;
      }
      for (const stmt of statements) {
        await this.driver.query(stmt);
      }
    })().catch((err: unknown) => {
      this.schemaReady = null;
      throw err;
    });
    return this.schemaReady;
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.txTail.then(work, work);
    this.txTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async inTransaction<T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T> {
    await this.ensureSchema();
    return this.runSerialized(async () => {
      if (typeof this.driver.transaction === "function") {
        return this.driver.transaction(fn);
      }
      await this.driver.query("BEGIN");
      try {
        const out = await fn(this.driver);
        await this.driver.query("COMMIT");
        return out;
      } catch (err) {
        await this.driver.query("ROLLBACK").catch(() => undefined);
        throw err;
      }
    });
  }

  async load(shapeKey: string): Promise<PersistedShapeCacheState<TRecord> | null> {
    await this.ensureSchema();
    return this.runSerialized(async () => {
      const metaRes = await this.driver.query<{
        last_offset: string | number;
        last_lsn: string | null;
        rls_role: string | null;
      }>(
        `SELECT last_offset, last_lsn, rls_role
         FROM ${this.schemaIdent}.shape_meta
         WHERE shape_key = $1
         LIMIT 1`,
        [shapeKey],
      );
      const meta = metaRes.rows[0];
      if (!meta) return null;

      const rowsRes = await this.driver.query<{
        row_key: string;
        record: unknown;
      }>(
        `SELECT row_key, record
         FROM ${this.schemaIdent}.shape_rows
         WHERE shape_key = $1
         ORDER BY row_ord ASC, row_key ASC`,
        [shapeKey],
      );

      const rows: Array<ShapeSnapshotRow<TRecord>> = rowsRes.rows.map((r) => ({
        key: String(r.row_key),
        record: normalizeRecordObject<TRecord>(r.record),
      }));

      return {
        shapeKey,
        offset: Math.max(0, Math.trunc(Number(meta.last_offset) || 0)),
        lsn: typeof meta.last_lsn === "string" ? meta.last_lsn : null,
        rlsRole: typeof meta.rls_role === "string" ? meta.rls_role : null,
        rows,
      };
    });
  }

  async replaceSnapshot(state: PersistedShapeCacheState<TRecord>): Promise<void> {
    await this.inTransaction(async (tx) => {
      await tx.query(`DELETE FROM ${this.schemaIdent}.shape_rows WHERE shape_key = $1`, [
        state.shapeKey,
      ]);

      for (let start = 0; start < state.rows.length; start += SNAPSHOT_UNNEST_BATCH_SIZE) {
        const slice = state.rows.slice(start, start + SNAPSHOT_UNNEST_BATCH_SIZE);
        const keys: string[] = [];
        const ords: number[] = [];
        const recordsJson: string[] = [];
        for (let idx = 0; idx < slice.length; idx += 1) {
          const item = slice[idx]!;
          if (!item.key) continue;
          keys.push(item.key);
          ords.push(start + idx);
          recordsJson.push(JSON.stringify(item.record ?? {}));
        }
        if (keys.length === 0) continue;

        await tx.query(
          `INSERT INTO ${this.schemaIdent}.shape_rows (shape_key, row_key, row_ord, record, updated_at)
           SELECT $1, u.k, u.ord, u.rec::jsonb, clock_timestamp()
           FROM unnest($2::text[], $3::int4[], $4::text[]) AS u(k, ord, rec)
           ON CONFLICT (shape_key, row_key)
           DO UPDATE SET
             row_ord = EXCLUDED.row_ord,
             record = EXCLUDED.record,
             updated_at = EXCLUDED.updated_at`,
          [state.shapeKey, keys, ords, recordsJson],
        );
      }

      await tx.query(
        `INSERT INTO ${this.schemaIdent}.shape_meta (shape_key, last_offset, last_lsn, rls_role, updated_at)
         VALUES ($1, $2, $3, $4, clock_timestamp())
         ON CONFLICT (shape_key)
         DO UPDATE SET
           last_offset = EXCLUDED.last_offset,
           last_lsn = EXCLUDED.last_lsn,
           rls_role = EXCLUDED.rls_role,
           updated_at = EXCLUDED.updated_at`,
        [state.shapeKey, Math.max(0, Math.trunc(state.offset)), state.lsn, state.rlsRole],
      );
    });
  }

  async applyDelta(input: {
    shapeKey: string;
    change: ShapeChangeEvent<TRecord>;
    offset: number;
    lsn: string | null;
    rlsRole: string | null;
  }): Promise<void> {
    const targetOffset = Math.max(0, Math.trunc(input.offset));
    await this.inTransaction(async (tx) => {
      const metaRes = await tx.query<{ last_offset: string | number }>(
        `SELECT last_offset FROM ${this.schemaIdent}.shape_meta WHERE shape_key = $1 LIMIT 1`,
        [input.shapeKey],
      );
      const persistedOffset = Number(metaRes.rows[0]?.last_offset ?? -1);
      if (Number.isFinite(persistedOffset) && persistedOffset >= targetOffset) {
        return;
      }

      const op = input.change.op.toLowerCase();
      if (op === "delete") {
        await tx.query(
          `DELETE FROM ${this.schemaIdent}.shape_rows WHERE shape_key = $1 AND row_key = $2`,
          [input.shapeKey, input.change.key],
        );
      } else if (input.change.key) {
        await tx.query(
          `INSERT INTO ${this.schemaIdent}.shape_rows (shape_key, row_key, row_ord, record, updated_at)
           VALUES (
             $1,
             $2,
             COALESCE((SELECT MAX(row_ord) + 1 FROM ${this.schemaIdent}.shape_rows WHERE shape_key = $1), 0),
             $3::jsonb,
             clock_timestamp()
           )
           ON CONFLICT (shape_key, row_key)
           DO UPDATE SET
             record = EXCLUDED.record,
             updated_at = EXCLUDED.updated_at`,
          [input.shapeKey, input.change.key, JSON.stringify(input.change.record ?? {})],
        );
      }

      await tx.query(
        `INSERT INTO ${this.schemaIdent}.shape_meta (shape_key, last_offset, last_lsn, rls_role, updated_at)
         VALUES ($1, $2, $3, $4, clock_timestamp())
         ON CONFLICT (shape_key)
         DO UPDATE SET
           last_offset = GREATEST(${this.schemaIdent}.shape_meta.last_offset, EXCLUDED.last_offset),
           last_lsn = COALESCE(EXCLUDED.last_lsn, ${this.schemaIdent}.shape_meta.last_lsn),
           rls_role = COALESCE(EXCLUDED.rls_role, ${this.schemaIdent}.shape_meta.rls_role),
           updated_at = EXCLUDED.updated_at`,
        [input.shapeKey, targetOffset, input.lsn, input.rlsRole],
      );
    });
  }

  async saveCheckpoint(input: {
    shapeKey: string;
    offset: number;
    lsn: string | null;
    rlsRole: string | null;
  }): Promise<void> {
    const targetOffset = Math.max(0, Math.trunc(input.offset));
    await this.inTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.schemaIdent}.shape_meta (shape_key, last_offset, last_lsn, rls_role, updated_at)
         VALUES ($1, $2, $3, $4, clock_timestamp())
         ON CONFLICT (shape_key)
         DO UPDATE SET
           last_offset = GREATEST(${this.schemaIdent}.shape_meta.last_offset, EXCLUDED.last_offset),
           last_lsn = COALESCE(EXCLUDED.last_lsn, ${this.schemaIdent}.shape_meta.last_lsn),
           rls_role = COALESCE(EXCLUDED.rls_role, ${this.schemaIdent}.shape_meta.rls_role),
           updated_at = EXCLUDED.updated_at`,
        [input.shapeKey, targetOffset, input.lsn, input.rlsRole],
      );
    });
  }

  async clear(shapeKey: string): Promise<void> {
    await this.inTransaction(async (tx) => {
      await tx.query(`DELETE FROM ${this.schemaIdent}.shape_rows WHERE shape_key = $1`, [shapeKey]);
      await tx.query(`DELETE FROM ${this.schemaIdent}.shape_meta WHERE shape_key = $1`, [shapeKey]);
    });
  }
}

export interface MinimalIndexedDbRequest<TResult = unknown> {
  result: TResult;
  error: unknown;
  onsuccess: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface MinimalIndexedDbOpenRequest
  extends MinimalIndexedDbRequest<MinimalIndexedDbDatabase> {
  onupgradeneeded: ((event: unknown) => void) | null;
}

export interface MinimalIndexedDbIndex {
  getAll(key?: string): MinimalIndexedDbRequest<unknown[]>;
  getAllKeys?(key?: string): MinimalIndexedDbRequest<string[]>;
}

export interface MinimalIndexedDbObjectStore {
  get(key: string): MinimalIndexedDbRequest<unknown>;
  getAll(): MinimalIndexedDbRequest<unknown[]>;
  put(value: unknown): MinimalIndexedDbRequest<unknown>;
  delete(key: string): MinimalIndexedDbRequest<unknown>;
  createIndex(
    name: string,
    keyPath: string,
    options?: { unique?: boolean },
  ): MinimalIndexedDbIndex;
  index(name: string): MinimalIndexedDbIndex;
}

export interface MinimalIndexedDbTransaction {
  oncomplete: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onabort?: ((event: unknown) => void) | null;
  error?: unknown;
  objectStore(name: string): MinimalIndexedDbObjectStore;
}

export interface MinimalIndexedDbObjectStoreNames {
  contains(name: string): boolean;
}

export interface MinimalIndexedDbDatabase {
  objectStoreNames: MinimalIndexedDbObjectStoreNames;
  createObjectStore(
    name: string,
    options: { keyPath: string },
  ): MinimalIndexedDbObjectStore;
  transaction(
    storeNames: string[],
    mode: "readonly" | "readwrite",
  ): MinimalIndexedDbTransaction;
  close(): void;
}

export interface MinimalIndexedDbFactory {
  open(name: string, version?: number): MinimalIndexedDbOpenRequest;
}

export interface IndexedDbShapePersistenceOptions {
  dbName?: string;
  indexedDB?: MinimalIndexedDbFactory;
}

interface IdbMetaRecord {
  shapeKey: string;
  offset: number;
  lsn: string | null;
  rlsRole: string | null;
  updatedAt: number;
}

interface IdbRowRecord<TRecord extends Record<string, unknown>> {
  pk: string;
  shapeKey: string;
  rowKey: string;
  rowOrd: number;
  record: TRecord;
}

const IDB_META_STORE = "shape_meta";
const IDB_ROWS_STORE = "shape_rows";
const IDB_SHAPE_INDEX = "by_shape_key";

function makeIdbRowPk(shapeKey: string, rowKey: string): string {
  return `${encodeURIComponent(shapeKey)}:${rowKey}`;
}

function awaitIdbRequest<T>(req: MinimalIndexedDbRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(
        req.error instanceof Error
          ? req.error
          : new Error(String(req.error ?? "IndexedDB request failed")),
      );
  });
}

function awaitIdbTransaction(tx: MinimalIndexedDbTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    const fail = () =>
      reject(
        tx.error instanceof Error
          ? tx.error
          : new Error(String(tx.error ?? "IndexedDB transaction failed")),
      );
    tx.onerror = fail;
    if ("onabort" in tx) {
      tx.onabort = fail;
    }
  });
}

/**
 * Lightweight browser IndexedDB persistence adapter for {@link SupaCloudShapeStore}
 * in environments that do not load an embedded WASM PGlite instance.
 */
export class IndexedDbShapePersistenceAdapter<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> implements ShapePersistenceAdapter<TRecord>
{
  private readonly dbName: string;
  private readonly idbFactory: MinimalIndexedDbFactory;
  private dbPromise: Promise<MinimalIndexedDbDatabase> | null = null;
  private queueTail: Promise<void> = Promise.resolve();

  constructor(options: IndexedDbShapePersistenceOptions = {}) {
    this.dbName = options.dbName ?? "supacloud_shape_sync_v1";
    const resolved =
      options.indexedDB ??
      (globalThis as { indexedDB?: MinimalIndexedDbFactory }).indexedDB;
    if (!resolved) {
      throw new Error(
        "IndexedDbShapePersistenceAdapter requires globalThis.indexedDB or options.indexedDB",
      );
    }
    this.idbFactory = resolved;
  }

  private openDb(): Promise<MinimalIndexedDbDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<MinimalIndexedDbDatabase>((resolve, reject) => {
      const req = this.idbFactory.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_META_STORE)) {
          db.createObjectStore(IDB_META_STORE, { keyPath: "shapeKey" });
        }
        if (!db.objectStoreNames.contains(IDB_ROWS_STORE)) {
          const store = db.createObjectStore(IDB_ROWS_STORE, { keyPath: "pk" });
          store.createIndex(IDB_SHAPE_INDEX, "shapeKey", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        this.dbPromise = null;
        reject(
          req.error instanceof Error
            ? req.error
            : new Error(String(req.error ?? "IndexedDB open failed")),
        );
      };
    });
    return this.dbPromise;
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queueTail.then(work, work);
    this.queueTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async readShapeRowsFromStore(
    rowsStore: MinimalIndexedDbObjectStore,
    shapeKey: string,
  ): Promise<Array<IdbRowRecord<TRecord>>> {
    let rawItems: unknown[];
    try {
      const idx = rowsStore.index(IDB_SHAPE_INDEX);
      rawItems = await awaitIdbRequest(idx.getAll(shapeKey));
    } catch {
      const all = await awaitIdbRequest(rowsStore.getAll());
      rawItems = all.filter(
        (item) =>
          Boolean(item) &&
          typeof item === "object" &&
          (item as { shapeKey?: unknown }).shapeKey === shapeKey,
      );
    }
    const typed = rawItems.filter(
      (item): item is IdbRowRecord<TRecord> =>
        Boolean(item) &&
        typeof item === "object" &&
        (item as { shapeKey?: unknown }).shapeKey === shapeKey &&
        typeof (item as { rowKey?: unknown }).rowKey === "string",
    );
    typed.sort((a, b) =>
      a.rowOrd !== b.rowOrd ? a.rowOrd - b.rowOrd : a.rowKey.localeCompare(b.rowKey),
    );
    return typed;
  }

  async load(shapeKey: string): Promise<PersistedShapeCacheState<TRecord> | null> {
    return this.runSerialized(async () => {
      const db = await this.openDb();
      const tx = db.transaction([IDB_META_STORE, IDB_ROWS_STORE], "readonly");
      const metaRaw = await awaitIdbRequest(tx.objectStore(IDB_META_STORE).get(shapeKey));
      if (!metaRaw || typeof metaRaw !== "object") {
        await awaitIdbTransaction(tx);
        return null;
      }
      const meta = metaRaw as IdbMetaRecord;
      const rowRecords = await this.readShapeRowsFromStore(
        tx.objectStore(IDB_ROWS_STORE),
        shapeKey,
      );
      await awaitIdbTransaction(tx);
      return {
        shapeKey,
        offset: Math.max(0, Math.trunc(Number(meta.offset) || 0)),
        lsn: typeof meta.lsn === "string" ? meta.lsn : null,
        rlsRole: typeof meta.rlsRole === "string" ? meta.rlsRole : null,
        rows: rowRecords.map((r) => ({ key: r.rowKey, record: r.record })),
      };
    });
  }

  async replaceSnapshot(state: PersistedShapeCacheState<TRecord>): Promise<void> {
    return this.runSerialized(async () => {
      const db = await this.openDb();
      const tx = db.transaction([IDB_META_STORE, IDB_ROWS_STORE], "readwrite");
      const rowsStore = tx.objectStore(IDB_ROWS_STORE);
      const existing = await this.readShapeRowsFromStore(rowsStore, state.shapeKey);
      for (const old of existing) {
        rowsStore.delete(old.pk);
      }
      for (let i = 0; i < state.rows.length; i += 1) {
        const item = state.rows[i]!;
        if (!item.key) continue;
        const entry: IdbRowRecord<TRecord> = {
          pk: makeIdbRowPk(state.shapeKey, item.key),
          shapeKey: state.shapeKey,
          rowKey: item.key,
          rowOrd: i,
          record: item.record,
        };
        rowsStore.put(entry);
      }
      const meta: IdbMetaRecord = {
        shapeKey: state.shapeKey,
        offset: Math.max(0, Math.trunc(state.offset)),
        lsn: state.lsn,
        rlsRole: state.rlsRole,
        updatedAt: Date.now(),
      };
      tx.objectStore(IDB_META_STORE).put(meta);
      await awaitIdbTransaction(tx);
    });
  }

  async applyDelta(input: {
    shapeKey: string;
    change: ShapeChangeEvent<TRecord>;
    offset: number;
    lsn: string | null;
    rlsRole: string | null;
  }): Promise<void> {
    const targetOffset = Math.max(0, Math.trunc(input.offset));
    return this.runSerialized(async () => {
      const db = await this.openDb();
      const tx = db.transaction([IDB_META_STORE, IDB_ROWS_STORE], "readwrite");
      const metaStore = tx.objectStore(IDB_META_STORE);
      const rowsStore = tx.objectStore(IDB_ROWS_STORE);
      const priorRaw = await awaitIdbRequest(metaStore.get(input.shapeKey));
      const prior =
        priorRaw && typeof priorRaw === "object" ? (priorRaw as IdbMetaRecord) : null;
      if (prior && prior.offset >= targetOffset) {
        await awaitIdbTransaction(tx);
        return;
      }

      const op = input.change.op.toLowerCase();
      const pk = makeIdbRowPk(input.shapeKey, input.change.key);
      if (op === "delete") {
        rowsStore.delete(pk);
      } else if (input.change.key) {
        const existingRaw = await awaitIdbRequest(rowsStore.get(pk));
        const existingOrd =
          existingRaw &&
          typeof existingRaw === "object" &&
          typeof (existingRaw as { rowOrd?: unknown }).rowOrd === "number"
            ? (existingRaw as { rowOrd: number }).rowOrd
            : Date.now();
        const entry: IdbRowRecord<TRecord> = {
          pk,
          shapeKey: input.shapeKey,
          rowKey: input.change.key,
          rowOrd: existingOrd,
          record: input.change.record,
        };
        rowsStore.put(entry);
      }

      const nextMeta: IdbMetaRecord = {
        shapeKey: input.shapeKey,
        offset: prior ? Math.max(prior.offset, targetOffset) : targetOffset,
        lsn: input.lsn ?? prior?.lsn ?? null,
        rlsRole: input.rlsRole ?? prior?.rlsRole ?? null,
        updatedAt: Date.now(),
      };
      metaStore.put(nextMeta);
      await awaitIdbTransaction(tx);
    });
  }

  async saveCheckpoint(input: {
    shapeKey: string;
    offset: number;
    lsn: string | null;
    rlsRole: string | null;
  }): Promise<void> {
    const targetOffset = Math.max(0, Math.trunc(input.offset));
    return this.runSerialized(async () => {
      const db = await this.openDb();
      const tx = db.transaction([IDB_META_STORE], "readwrite");
      const metaStore = tx.objectStore(IDB_META_STORE);
      const priorRaw = await awaitIdbRequest(metaStore.get(input.shapeKey));
      const prior =
        priorRaw && typeof priorRaw === "object" ? (priorRaw as IdbMetaRecord) : null;
      const nextMeta: IdbMetaRecord = {
        shapeKey: input.shapeKey,
        offset: prior ? Math.max(prior.offset, targetOffset) : targetOffset,
        lsn: input.lsn ?? prior?.lsn ?? null,
        rlsRole: input.rlsRole ?? prior?.rlsRole ?? null,
        updatedAt: Date.now(),
      };
      metaStore.put(nextMeta);
      await awaitIdbTransaction(tx);
    });
  }

  async clear(shapeKey: string): Promise<void> {
    return this.runSerialized(async () => {
      const db = await this.openDb();
      const tx = db.transaction([IDB_META_STORE, IDB_ROWS_STORE], "readwrite");
      const rowsStore = tx.objectStore(IDB_ROWS_STORE);
      const existing = await this.readShapeRowsFromStore(rowsStore, shapeKey);
      for (const old of existing) {
        rowsStore.delete(old.pk);
      }
      tx.objectStore(IDB_META_STORE).delete(shapeKey);
      await awaitIdbTransaction(tx);
    });
  }

  async close(): Promise<void> {
    if (!this.dbPromise) return;
    const db = await this.dbPromise.catch(() => null);
    this.dbPromise = null;
    db?.close();
  }
}


export interface KeyValueShapeStorageDriver {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export interface StorageShapePersistenceOptions {
  /** Key prefix in key-value storage. Defaults to `"supacloud:shape:"`. */
  keyPrefix?: string;
}

interface StoredShapeBundle<TRecord extends Record<string, unknown>> {
  version: 1;
  shapeKey: string;
  offset: number;
  lsn: string | null;
  rlsRole: string | null;
  rows: Array<ShapeSnapshotRow<TRecord>>;
  updatedAt: number;
}

/**
 * Key-value storage persistence adapter for {@link SupaCloudShapeStore}, designed
 * for WeChat / Mpx / UniApp / Taro Mini-Programs (`createMiniProgramStorage()`),
 * React Native `AsyncStorage`, and lightweight non-IndexedDB runtimes.
 */
export class StorageShapePersistenceAdapter<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> implements ShapePersistenceAdapter<TRecord>
{
  private readonly keyPrefix: string;
  private queueTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly storage: KeyValueShapeStorageDriver,
    options: StorageShapePersistenceOptions = {},
  ) {
    this.keyPrefix = options.keyPrefix ?? "supacloud:shape:";
  }

  private storageKeyFor(shapeKey: string): string {
    return `${this.keyPrefix}${encodeURIComponent(shapeKey)}`;
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queueTail.then(work, work);
    this.queueTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async readBundle(shapeKey: string): Promise<StoredShapeBundle<TRecord> | null> {
    const raw = await this.storage.getItem(this.storageKeyFor(shapeKey));
    if (typeof raw !== "string" || !raw.trim()) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        (parsed as { shapeKey?: unknown }).shapeKey !== shapeKey ||
        !Array.isArray((parsed as { rows?: unknown }).rows)
      ) {
        return null;
      }
      const rec = parsed as StoredShapeBundle<TRecord>;
      return {
        version: 1,
        shapeKey,
        offset: Math.max(0, Math.trunc(Number(rec.offset) || 0)),
        lsn: typeof rec.lsn === "string" ? rec.lsn : null,
        rlsRole: typeof rec.rlsRole === "string" ? rec.rlsRole : null,
        rows: rec.rows.filter(
          (item): item is ShapeSnapshotRow<TRecord> =>
            Boolean(item) && typeof item === "object" && typeof item.key === "string",
        ),
        updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
      };
    } catch {
      return null;
    }
  }

  private async writeBundle(bundle: StoredShapeBundle<TRecord>): Promise<void> {
    await this.storage.setItem(this.storageKeyFor(bundle.shapeKey), JSON.stringify(bundle));
  }

  async load(shapeKey: string): Promise<PersistedShapeCacheState<TRecord> | null> {
    return this.runSerialized(async () => {
      const bundle = await this.readBundle(shapeKey);
      if (!bundle) return null;
      return {
        shapeKey,
        offset: bundle.offset,
        lsn: bundle.lsn,
        rlsRole: bundle.rlsRole,
        rows: bundle.rows,
      };
    });
  }

  async replaceSnapshot(state: PersistedShapeCacheState<TRecord>): Promise<void> {
    return this.runSerialized(async () => {
      await this.writeBundle({
        version: 1,
        shapeKey: state.shapeKey,
        offset: Math.max(0, Math.trunc(state.offset)),
        lsn: state.lsn,
        rlsRole: state.rlsRole,
        rows: state.rows.filter((r) => Boolean(r.key)),
        updatedAt: Date.now(),
      });
    });
  }

  async applyDelta(input: {
    shapeKey: string;
    change: ShapeChangeEvent<TRecord>;
    offset: number;
    lsn: string | null;
    rlsRole: string | null;
  }): Promise<void> {
    const targetOffset = Math.max(0, Math.trunc(input.offset));
    return this.runSerialized(async () => {
      const prior = await this.readBundle(input.shapeKey);
      if (prior && prior.offset >= targetOffset) return;

      const rowMap = new Map<string, TRecord>();
      if (prior) {
        for (const r of prior.rows) {
          if (r.key) rowMap.set(r.key, r.record);
        }
      }
      const op = input.change.op.toLowerCase();
      if (op === "delete") {
        rowMap.delete(input.change.key);
      } else if (input.change.key) {
        rowMap.set(input.change.key, input.change.record);
      }
      const rows: Array<ShapeSnapshotRow<TRecord>> = [];
      for (const [key, record] of rowMap.entries()) {
        rows.push({ key, record });
      }
      await this.writeBundle({
        version: 1,
        shapeKey: input.shapeKey,
        offset: prior ? Math.max(prior.offset, targetOffset) : targetOffset,
        lsn: input.lsn ?? prior?.lsn ?? null,
        rlsRole: input.rlsRole ?? prior?.rlsRole ?? null,
        rows,
        updatedAt: Date.now(),
      });
    });
  }

  async saveCheckpoint(input: {
    shapeKey: string;
    offset: number;
    lsn: string | null;
    rlsRole: string | null;
  }): Promise<void> {
    const targetOffset = Math.max(0, Math.trunc(input.offset));
    return this.runSerialized(async () => {
      const prior = await this.readBundle(input.shapeKey);
      await this.writeBundle({
        version: 1,
        shapeKey: input.shapeKey,
        offset: prior ? Math.max(prior.offset, targetOffset) : targetOffset,
        lsn: input.lsn ?? prior?.lsn ?? null,
        rlsRole: input.rlsRole ?? prior?.rlsRole ?? null,
        rows: prior ? prior.rows : [],
        updatedAt: Date.now(),
      });
    });
  }

  async clear(shapeKey: string): Promise<void> {
    return this.runSerialized(async () => {
      await this.storage.removeItem(this.storageKeyFor(shapeKey));
    });
  }
}
