/**
 * Embedded Shape Stream & Consistent RLS Snapshot Engine for SupaCloud Lite.
 *
 * Brings 100% protocol and security parity with `crates/realtime-gateway`
 * (`ShapeStreamHub` + `PostgresShapeSnapshotProvider`) to PGlite and embedded
 * PostgreSQL:
 * - Persists Shape definitions (`realtime.shape_streams`) and monotonic delta
 *   ring buffers (`realtime.shape_stream_events`) for cold-start recovery.
 * - Bridges `Database` CDC triggers (`INSERT` / `UPDATE` / `DELETE`) directly
 *   into matching Shapes with automatic out-of-filter `UPDATE` synthetic
 *   `delete` eviction.
 * - Executes RLS-isolated (`db.withContext(ctx)`) WAL-LSN-aligned initial and
 *   `must_refetch` table snapshots with TTL-bounded frozen multi-chunk keyset
 *   pagination (`snapshot_id` + `cursor`).
 * - Enforces per-subscriber RLS visibility on live WebSocket fan-out, backlog
 *   replay, and HTTP `/pull`, emitting synthetic `op: "delete"` (`record: {}`)
 *   eviction frames when an `UPDATE` transfers a row outside a subscriber's RLS
 *   policy and sanitizing `DELETE` payloads on RLS-enabled tables.
 */
import { quoteIdent, type CdcEvent, type Database, type Querier } from '../db/database.js'
import type { RequestContext } from '../types.js'
import type { ShapeCoreRequest, ShapeCoreResponse } from './core-ffi.js'
import type { RealtimeSocketLike } from './engine.js'

export interface RealtimeShapeCoreLike {
  readonly supportsShapeV2?: boolean
  callShape?: (request: ShapeCoreRequest) => ShapeCoreResponse
}

const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/
const SHAPE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

const DEFAULT_MAX_BUFFER = 1024
const MIN_MAX_BUFFER = 16
const MAX_MAX_BUFFER = 50_000

const DEFAULT_SNAPSHOT_LIMIT = 1_000
const MAX_SNAPSHOT_LIMIT = 10_000
const MAX_FROZEN_SNAPSHOT_ROWS = 50_000
const DEFAULT_WS_CHUNK_SIZE = 500
const SNAPSHOT_LEASE_TTL_MS = 60_000
const MAX_HELD_LEASES_PER_TENANT = 16

const ENSURE_LITE_SHAPE_SCHEMA_SQL = `
create schema if not exists realtime;

create table if not exists realtime.shape_streams (
  tenant_id text not null,
  shape_key text not null,
  schema_name text not null default 'public',
  table_name text not null,
  where_eq jsonb not null default '{}'::jsonb,
  columns jsonb not null default '[]'::jsonb,
  max_buffer integer not null default 1024,
  next_offset bigint not null default 1,
  known_keys jsonb not null default '[]'::jsonb,
  filter_column text,
  cursor_column text,
  deleted_column text,
  inserted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, shape_key)
);

create table if not exists realtime.shape_stream_events (
  tenant_id text not null,
  shape_key text not null,
  event_offset bigint not null,
  op text not null,
  row_key text not null,
  record jsonb not null default '{}'::jsonb,
  ts_ms bigint not null,
  inserted_at timestamptz not null default now(),
  primary key (tenant_id, shape_key, event_offset)
);

create index if not exists idx_lite_shape_events_lookup
  on realtime.shape_stream_events (tenant_id, shape_key, event_offset asc);

create table if not exists realtime.shape_checkpoints (
  tenant_id text not null,
  client_id text not null,
  shape_key text not null,
  last_cursor text not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, client_id, shape_key)
);
`

export type LiteShapeSnapshotMode = 'auto' | 'always' | 'never'

export interface LiteShapeDefinition {
  shape_key: string
  schema: string
  table: string
  where_eq: Record<string, unknown>
  columns: string[]
  max_buffer: number
  filter_column?: string | null
  cursor_column?: string | null
  deleted_column?: string | null
}

export interface LiteShapeSummary {
  shape_key: string
  schema: string
  table: string
  where_eq: Record<string, unknown>
  columns: string[]
  max_buffer: number
  next_offset: number
  min_retained_offset: number
  buffered_events: number
  active_subscribers: number
  filter_column?: string | null
  cursor_column?: string | null
  deleted_column?: string | null
  updated_at: string
}

export interface LiteShapeSnapshotRow {
  key: string
  record: Record<string, unknown>
}

export interface LiteShapeSnapshotPayload {
  mode: 'initial' | 'refetch'
  offset: number
  lsn?: string
  row_count: number
  truncated: boolean
  chunk_index: number
  has_more: boolean
  next_cursor?: string
  snapshot_id?: string
  rls_role?: string
  rows: LiteShapeSnapshotRow[]
}

export interface LiteShapeChangeEvent {
  offset: number
  op: 'insert' | 'update' | 'upsert' | 'delete'
  key: string
  record: Record<string, unknown>
  ts_ms: number
}

export interface LiteShapePullResponse {
  shape_key: string
  engine?: 'realtime'
  next_offset: number
  min_retained_offset: number
  must_refetch: boolean
  up_to_date: boolean
  cache_action: 'replace' | 'stage_chunk' | 'append'
  recovered_via_snapshot: boolean
  snapshot?: LiteShapeSnapshotPayload
  changes: LiteShapeChangeEvent[]
}

export interface LiteShapeConnectParams {
  tenantId: string
  shapeKey: string
  ctx: RequestContext
  offset?: number
  snapshot?: LiteShapeSnapshotMode
  snapshotLimit?: number
  chunkSize?: number
}

export class LiteShapeError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400
  ) {
    super(message)
    this.name = 'LiteShapeError'
  }
}

interface ShapeEntry {
  tenantId: string
  definition: LiteShapeDefinition
  nextOffset: number
  events: LiteShapeChangeEvent[]
  knownKeys: Set<string>
  subscribers: Set<ShapeSubscriber>
  updatedAt: string
}

interface ShapeSubscriber {
  id: number
  socket: RealtimeSocketLike
  ctx: RequestContext
  visibleKeys: Set<string> | null
  ready: boolean
  pendingLiveQueue: LiteShapeChangeEvent[]
  closed: boolean
}

interface HeldSnapshotLease {
  snapshotId: string
  tenantId: string
  shapeKey: string
  rlsFingerprint: string
  rlsRole: string | undefined
  lsn: string | undefined
  cutoverOffset: number
  rows: LiteShapeSnapshotRow[]
  truncated: boolean
  expiresAtMs: number
}

function assertIdentifier(raw: string, label: string): string {
  const clean = raw.trim()
  if (!IDENTIFIER_RE.test(clean)) {
    throw new LiteShapeError(`Invalid SQL identifier for ${label}: '${raw}'`, 400)
  }
  return clean
}

function assertShapeKey(raw: string): string {
  const clean = raw.trim()
  if (!SHAPE_KEY_RE.test(clean)) {
    throw new LiteShapeError(
      'shape_key must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$',
      400
    )
  }
  return clean
}

function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || !Number.isFinite(val)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(val)))
}

function bypassesRls(ctx: RequestContext): boolean {
  return ctx.role === 'service_role' || ctx.role === 'supabase_admin' || ctx.role === 'postgres'
}

function rlsFingerprintFor(ctx: RequestContext): string {
  if (bypassesRls(ctx)) return `bypass:${ctx.role}`
  const sub = typeof ctx.claims?.['sub'] === 'string' ? ctx.claims['sub'] : ''
  const email = typeof ctx.claims?.['email'] === 'string' ? ctx.claims['email'] : ''
  const claimsJson = ctx.claims ? JSON.stringify(sortJson(ctx.claims)) : ''
  return `rls:${ctx.role}:${sub}:${email}:${claimsJson}`
}

function sortJson(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(sortJson)
  if (val && typeof val === 'object') {
    return Object.fromEntries(
      Object.entries(val as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, sortJson(v)])
    )
  }
  return val
}

function encodeCursor(index: number, lastKey: string): string {
  const json = JSON.stringify({ i: index, k: lastKey })
  return Buffer.from(json, 'utf8').toString('base64url')
}

function decodeCursor(raw: string): { i: number; k: string } {
  try {
    const text = Buffer.from(raw, 'base64url').toString('utf8')
    const parsed = JSON.parse(text) as { i?: unknown; k?: unknown }
    if (
      typeof parsed.i !== 'number' ||
      !Number.isInteger(parsed.i) ||
      parsed.i < 0 ||
      typeof parsed.k !== 'string'
    ) {
      throw new Error('bad cursor shape')
    }
    return { i: parsed.i, k: parsed.k }
  } catch {
    throw new LiteShapeError('Invalid snapshot pagination cursor', 400)
  }
}

function matchesWhereEq(
  whereEq: Record<string, unknown>,
  row: Record<string, unknown> | null | undefined
): boolean {
  const entries = Object.entries(whereEq)
  if (entries.length === 0) return true
  if (!row) return false
  for (const [col, expected] of entries) {
    if (!(col in row)) return false
    const actual = row[col]
    if (expected === null) {
      if (actual !== null) return false
    } else if (typeof expected === 'boolean' || typeof expected === 'number') {
      if (actual !== expected && String(actual) !== String(expected)) return false
    } else if (String(actual ?? '') !== String(expected)) {
      return false
    }
  }
  return true
}

function projectColumns(
  record: Record<string, unknown>,
  columns: readonly string[]
): Record<string, unknown> {
  if (columns.length === 0) return { ...record }
  const projected: Record<string, unknown> = {}
  for (const col of columns) {
    if (col in record) {
      projected[col] = record[col]
    }
  }
  return projected
}

function computeCacheDirective(
  snapshot: LiteShapeSnapshotPayload | undefined,
  mustRefetch: boolean
): {
  cache_action: 'replace' | 'stage_chunk' | 'append'
  recovered_via_snapshot: boolean
} {
  if (snapshot) {
    if (snapshot.has_more) {
      return { cache_action: 'stage_chunk', recovered_via_snapshot: false }
    }
    return {
      cache_action: 'replace',
      recovered_via_snapshot: Boolean(mustRefetch || snapshot.mode === 'refetch'),
    }
  }
  return { cache_action: 'append', recovered_via_snapshot: false }
}

export class LiteShapeStreamEngine {
  private readonly shapes = new Map<string, ShapeEntry>()
  private readonly snapshotLeases = new Map<string, HeldSnapshotLease>()
  private schemaReady: Promise<boolean> | null = null
  private catalogRecovered = false
  private subscriberSeq = 1
  private persistTail: Promise<void> = Promise.resolve()

  constructor(
    private readonly db: Database,
    private readonly core?: RealtimeShapeCoreLike
  ) {}

  get usesNativeShapeCore(): boolean {
    return Boolean(this.core?.callShape && this.core.supportsShapeV2 !== false)
  }

  private invokeShapeCore(request: ShapeCoreRequest): ShapeCoreResponse | null {
    if (!this.usesNativeShapeCore || !this.core?.callShape) return null
    return this.core.callShape(request)
  }

  private encodeSnapshotCursor(index: number, lastKey: string): string {
    const res = this.invokeShapeCore({ op: 'encode_cursor', index, last_key: lastKey })
    if (res?.ok && typeof res.cursor === 'string') return res.cursor
    return encodeCursor(index, lastKey)
  }

  private decodeSnapshotCursor(raw: string): { i: number; k: string } {
    const res = this.invokeShapeCore({ op: 'decode_cursor', cursor: raw, indexed: true })
    if (res) {
      if (
        !res.ok ||
        typeof res.index !== 'number' ||
        !Number.isInteger(res.index) ||
        res.index < 0 ||
        typeof res.last_key !== 'string'
      ) {
        throw new LiteShapeError('Invalid snapshot pagination cursor', 400)
      }
      return { i: res.index, k: res.last_key }
    }
    return decodeCursor(raw)
  }

  private mapKey(tenantId: string, shapeKey: string): string {
    return `${tenantId}\u0000${shapeKey}`
  }

  private canPersist(): boolean {
    return (
      !this.db.engine.minimalBootstrap &&
      typeof (this.db?.engine as { query?: unknown } | undefined)?.query === 'function'
    )
  }

  private ensureSchema(): Promise<boolean> {
    if (!this.canPersist()) return Promise.resolve(false)
    if (this.schemaReady) return this.schemaReady
    this.schemaReady = (async () => {
      try {
        await this.db.engine.exec(ENSURE_LITE_SHAPE_SCHEMA_SQL)
        return true
      } catch {
        this.schemaReady = null
        return false
      }
    })()
    return this.schemaReady
  }

  private enqueuePersist(work: () => Promise<void>): Promise<void> {
    const next = this.persistTail.then(work, work)
    this.persistTail = next.catch(() => undefined)
    return next
  }

  async start(): Promise<void> {
    if (this.catalogRecovered || !this.canPersist()) return
    if (!(await this.ensureSchema())) return
    const streamsRes = await this.db.engine.query<{
      tenant_id: string
      shape_key: string
      schema_name: string
      table_name: string
      where_eq: Record<string, unknown> | string
      columns: string[] | string
      max_buffer: number | string
      next_offset: number | string
      known_keys: string[] | string
      filter_column: string | null
      cursor_column: string | null
      deleted_column: string | null
      updated_at: string | Date
    }>(
      `select tenant_id, shape_key, schema_name, table_name, where_eq, columns,
              max_buffer, next_offset, known_keys, filter_column, cursor_column,
              deleted_column, updated_at
       from realtime.shape_streams
       order by tenant_id asc, shape_key asc`
    )

    for (const row of streamsRes.rows) {
      const k = this.mapKey(row.tenant_id, row.shape_key)
      if (this.shapes.has(k)) continue
      const whereEq =
        typeof row.where_eq === 'string'
          ? (JSON.parse(row.where_eq) as Record<string, unknown>)
          : (row.where_eq ?? {})
      const columns =
        typeof row.columns === 'string'
          ? (JSON.parse(row.columns) as string[])
          : Array.isArray(row.columns)
            ? row.columns
            : []
      const knownArr =
        typeof row.known_keys === 'string'
          ? (JSON.parse(row.known_keys) as string[])
          : Array.isArray(row.known_keys)
            ? row.known_keys
            : []
      const maxBuffer = clampInt(Number(row.max_buffer), DEFAULT_MAX_BUFFER, MIN_MAX_BUFFER, MAX_MAX_BUFFER)

      const eventsRes = await this.db.engine.query<{
        event_offset: number | string
        op: string
        row_key: string
        record: Record<string, unknown> | string
        ts_ms: number | string
      }>(
        `select event_offset, op, row_key, record, ts_ms
         from realtime.shape_stream_events
         where tenant_id = $1 and shape_key = $2
         order by event_offset asc`,
        [row.tenant_id, row.shape_key]
      )
      const events: LiteShapeChangeEvent[] = eventsRes.rows.slice(-maxBuffer).map((ev) => ({
        offset: Number(ev.event_offset),
        op: (ev.op as LiteShapeChangeEvent['op']) ?? 'upsert',
        key: ev.row_key,
        record:
          typeof ev.record === 'string'
            ? (JSON.parse(ev.record) as Record<string, unknown>)
            : (ev.record ?? {}),
        ts_ms: Number(ev.ts_ms),
      }))
      const maxEventOffset = events.length > 0 ? events[events.length - 1]!.offset : 0
      const nextOffset = Math.max(Number(row.next_offset) || 1, maxEventOffset + 1)

      const entry: ShapeEntry = {
        tenantId: row.tenant_id,
        definition: {
          shape_key: row.shape_key,
          schema: row.schema_name,
          table: row.table_name,
          where_eq: whereEq,
          columns,
          max_buffer: maxBuffer,
          filter_column: row.filter_column,
          cursor_column: row.cursor_column,
          deleted_column: row.deleted_column,
        },
        nextOffset,
        events,
        knownKeys: new Set(knownArr.map(String)),
        subscribers: new Set(),
        updatedAt:
          row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      }
      this.shapes.set(k, entry)
      this.invokeShapeCore({
        op: 'register_shape',
        tenant_id: row.tenant_id,
        shape_key: row.shape_key,
        schema: row.schema_name,
        table: row.table_name,
        where_eq: whereEq,
        columns,
        max_buffer: maxBuffer,
        hydrate: true,
        initial_latest_offset: Math.max(0, nextOffset - 1),
        initial_events: events,
        initial_known_keys: [...entry.knownKeys],
      })
      await this.db.ensureCdcTrigger(entry.definition.schema, entry.definition.table).catch(() => {})
    }
    this.catalogRecovered = true
  }

  async flush(): Promise<void> {
    await this.persistTail
  }

  async stop(): Promise<void> {
    await this.flush()
    for (const entry of this.shapes.values()) {
      for (const sub of entry.subscribers) {
        sub.closed = true
        try {
          sub.socket.close(1001, 'server shutting down')
        } catch {
          // already closed
        }
      }
      entry.subscribers.clear()
    }
    this.snapshotLeases.clear()
    this.shapes.clear()
    this.catalogRecovered = false
  }

  private minRetainedOffset(entry: ShapeEntry): number {
    if (entry.events.length === 0) return entry.nextOffset
    return entry.events[0]!.offset
  }

  private summarize(entry: ShapeEntry): LiteShapeSummary {
    return {
      shape_key: entry.definition.shape_key,
      schema: entry.definition.schema,
      table: entry.definition.table,
      where_eq: { ...entry.definition.where_eq },
      columns: [...entry.definition.columns],
      max_buffer: entry.definition.max_buffer,
      next_offset: entry.nextOffset,
      min_retained_offset: this.minRetainedOffset(entry),
      buffered_events: entry.events.length,
      active_subscribers: entry.subscribers.size,
      ...(entry.definition.filter_column !== undefined
        ? { filter_column: entry.definition.filter_column }
        : {}),
      ...(entry.definition.cursor_column !== undefined
        ? { cursor_column: entry.definition.cursor_column }
        : {}),
      ...(entry.definition.deleted_column !== undefined
        ? { deleted_column: entry.definition.deleted_column }
        : {}),
      updated_at: entry.updatedAt,
    }
  }

  async listShapes(tenantId: string): Promise<LiteShapeSummary[]> {
    await this.start()
    const list: LiteShapeSummary[] = []
    for (const entry of this.shapes.values()) {
      if (entry.tenantId === tenantId) {
        list.push(this.summarize(entry))
      }
    }
    list.sort((a, b) => a.shape_key.localeCompare(b.shape_key))
    return list
  }

  async hasShape(tenantId: string, shapeKey: string): Promise<boolean> {
    await this.start()
    return this.shapes.has(this.mapKey(tenantId, shapeKey))
  }

  async registerShape(
    tenantId: string,
    input: {
      shape_key: string
      schema?: string
      table: string
      where_eq?: Record<string, unknown>
      columns?: string[]
      max_buffer?: number
      filter_column?: string | null
      cursor_column?: string | null
      deleted_column?: string | null
    }
  ): Promise<LiteShapeSummary> {
    await this.start()
    const shapeKey = assertShapeKey(input.shape_key)
    const schema = assertIdentifier(input.schema ?? 'public', 'schema')
    const table = assertIdentifier(input.table, 'table')
    const columns = (input.columns ?? [])
      .filter((c) => c !== '*')
      .map((c) => assertIdentifier(c, 'column'))
    const whereEq: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(input.where_eq ?? {})) {
      whereEq[assertIdentifier(k, 'where_eq column')] = v
    }
    const filterColumn = input.filter_column
      ? assertIdentifier(input.filter_column, 'filter_column')
      : null
    const cursorColumn = input.cursor_column
      ? assertIdentifier(input.cursor_column, 'cursor_column')
      : null
    const deletedColumn = input.deleted_column
      ? assertIdentifier(input.deleted_column, 'deleted_column')
      : null
    const maxBuffer = clampInt(
      input.max_buffer,
      DEFAULT_MAX_BUFFER,
      MIN_MAX_BUFFER,
      MAX_MAX_BUFFER
    )

    if (!this.db.engine.minimalBootstrap) {
      await this.db.ensureCdcTrigger(schema, table).catch(() => {
        // Table may be created after shape registration or may be a view; snapshot query will validate.
      })
    }

    const key = this.mapKey(tenantId, shapeKey)
    const nowIso = new Date().toISOString()
    let entry = this.shapes.get(key)
    const nextDef: LiteShapeDefinition = {
      shape_key: shapeKey,
      schema,
      table,
      where_eq: whereEq,
      columns,
      max_buffer: maxBuffer,
      filter_column: filterColumn,
      cursor_column: cursorColumn,
      deleted_column: deletedColumn,
    }

    if (entry) {
      const defChanged =
        entry.definition.schema !== schema ||
        entry.definition.table !== table ||
        JSON.stringify(sortJson(entry.definition.where_eq)) !== JSON.stringify(sortJson(whereEq)) ||
        JSON.stringify(entry.definition.columns) !== JSON.stringify(columns)
      entry.definition = nextDef
      entry.updatedAt = nowIso
      if (defChanged) {
        // Bump offset fence and clear retained events so existing clients refetch cleanly.
        entry.events = []
        entry.knownKeys.clear()
      } else if (entry.events.length > maxBuffer) {
        entry.events = entry.events.slice(-maxBuffer)
      }
    } else {
      entry = {
        tenantId,
        definition: nextDef,
        nextOffset: 1,
        events: [],
        knownKeys: new Set(),
        subscribers: new Set(),
        updatedAt: nowIso,
      }
      this.shapes.set(key, entry)
    }

    this.invokeShapeCore({
      op: 'register_shape',
      tenant_id: tenantId,
      shape_key: shapeKey,
      schema,
      table,
      where_eq: whereEq,
      columns,
      max_buffer: maxBuffer,
    })

    if (this.canPersist()) {
      const snapEntry = entry
      await this.enqueuePersist(async () => {
        if (!(await this.ensureSchema())) return
        await this.db.engine.query(
          `insert into realtime.shape_streams (
             tenant_id, shape_key, schema_name, table_name, where_eq, columns,
             max_buffer, next_offset, known_keys, filter_column, cursor_column,
             deleted_column, inserted_at, updated_at
           )
           values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9::jsonb, $10, $11, $12, now(), now())
           on conflict (tenant_id, shape_key)
           do update set
             schema_name = excluded.schema_name,
             table_name = excluded.table_name,
             where_eq = excluded.where_eq,
             columns = excluded.columns,
             max_buffer = excluded.max_buffer,
             next_offset = greatest(realtime.shape_streams.next_offset, excluded.next_offset),
             known_keys = excluded.known_keys,
             filter_column = coalesce(excluded.filter_column, realtime.shape_streams.filter_column),
             cursor_column = coalesce(excluded.cursor_column, realtime.shape_streams.cursor_column),
             deleted_column = coalesce(excluded.deleted_column, realtime.shape_streams.deleted_column),
             updated_at = now()`,
          [
            tenantId,
            shapeKey,
            schema,
            table,
            JSON.stringify(whereEq),
            JSON.stringify(columns),
            maxBuffer,
            snapEntry.nextOffset,
            JSON.stringify([...snapEntry.knownKeys]),
            filterColumn,
            cursorColumn,
            deletedColumn,
          ]
        )
      })
    }

    return this.summarize(entry)
  }

  async deleteShape(tenantId: string, rawShapeKey: string): Promise<boolean> {
    await this.start()
    const shapeKey = assertShapeKey(rawShapeKey)
    const key = this.mapKey(tenantId, shapeKey)
    const existing = this.shapes.get(key)
    if (existing) {
      for (const sub of existing.subscribers) {
        sub.closed = true
        try {
          sub.socket.close(1000, 'shape deleted')
        } catch {
          // ignore
        }
      }
      existing.subscribers.clear()
      this.shapes.delete(key)
    }
    this.invokeShapeCore({
      op: 'delete_shape',
      tenant_id: tenantId,
      shape_key: shapeKey,
    })
    for (const [leaseId, lease] of this.snapshotLeases.entries()) {
      if (lease.tenantId === tenantId && lease.shapeKey === shapeKey) {
        this.snapshotLeases.delete(leaseId)
      }
    }

    let deletedFromDb = false
    if (this.canPersist() && (await this.ensureSchema())) {
      await this.enqueuePersist(async () => {
        await this.db.engine.query(
          `delete from realtime.shape_stream_events where tenant_id = $1 and shape_key = $2`,
          [tenantId, shapeKey]
        )
        const res = await this.db.engine.query<{ shape_key: string }>(
          `delete from realtime.shape_streams where tenant_id = $1 and shape_key = $2 returning shape_key`,
          [tenantId, shapeKey]
        )
        deletedFromDb = res.rows.length > 0
      })
    }
    return Boolean(existing) || deletedFromDb
  }

  async ackCheckpoint(
    tenantId: string,
    input: { client_id: string; shape_key: string; last_cursor: string }
  ): Promise<{
    project_ref: string
    client_id: string
    shape_key: string
    last_cursor: string
    updated_at: string
  }> {
    const clientId = input.client_id?.trim()
    if (!clientId) throw new LiteShapeError('client_id is required', 400)
    const shapeKey = assertShapeKey(input.shape_key)
    const nowIso = new Date().toISOString()
    if (this.canPersist() && (await this.ensureSchema())) {
      await this.db.engine.query(
        `insert into realtime.shape_checkpoints (tenant_id, client_id, shape_key, last_cursor, updated_at)
         values ($1, $2, $3, $4, now())
         on conflict (tenant_id, client_id, shape_key)
         do update set last_cursor = excluded.last_cursor, updated_at = now()`,
        [tenantId, clientId, shapeKey, String(input.last_cursor)]
      )
    }
    return {
      project_ref: tenantId,
      client_id: clientId,
      shape_key: shapeKey,
      last_cursor: String(input.last_cursor),
      updated_at: nowIso,
    }
  }

  private getShapeOrThrow(tenantId: string, rawShapeKey: string): ShapeEntry {
    const shapeKey = assertShapeKey(rawShapeKey)
    const entry = this.shapes.get(this.mapKey(tenantId, shapeKey))
    if (!entry) {
      throw new LiteShapeError(`Shape '${shapeKey}' not found for tenant '${tenantId}'`, 404)
    }
    return entry
  }

  /**
   * Resolves primary key columns in index definition order for `(schema, table)`.
   */
  private async resolvePrimaryKeyColumns(schema: string, table: string): Promise<string[]> {
    try {
      const info = await this.db.getSchemaInfo(schema)
      const tbl = info.tables.get(table)
      if (tbl && tbl.primaryKey.length > 0) return tbl.primaryKey
      const firstCol = tbl?.columns[0]?.name
      if (firstCol) return [firstCol]
    } catch {
      // ignore introspection errors
    }
    return ['id']
  }

  private extractRowKey(
    row: Record<string, unknown> | null | undefined,
    pkColumns: readonly string[]
  ): string | null {
    if (!row || pkColumns.length === 0) return null
    const parts: string[] = []
    for (const col of pkColumns) {
      const v = row[col]
      if (v === undefined || v === null) return null
      parts.push(String(v))
    }
    return parts.join(':')
  }

  /**
   * Ingests a manual delta or live CDC mutation into a Shape entry, persists to
   * `realtime.shape_stream_events`, and fans out RLS-filtered frames to live
   * WebSocket subscribers.
   */
  async ingestDelta(
    tenantId: string,
    rawShapeKey: string,
    input: {
      op: 'insert' | 'update' | 'upsert' | 'delete'
      key: string
      record?: Record<string, unknown>
    }
  ): Promise<LiteShapeChangeEvent> {
    await this.start()
    const entry = this.getShapeOrThrow(tenantId, rawShapeKey)
    return this.appendEntryDelta(entry, input.op, input.key, input.record ?? {})
  }

  private async commitEmittedDelta(
    entry: ShapeEntry,
    change: LiteShapeChangeEvent
  ): Promise<LiteShapeChangeEvent> {
    entry.events.push(change)
    if (entry.events.length > entry.definition.max_buffer) {
      entry.events.splice(0, entry.events.length - entry.definition.max_buffer)
    }
    entry.nextOffset = Math.max(entry.nextOffset, change.offset + 1)
    entry.updatedAt = new Date().toISOString()

    const minRetained = this.minRetainedOffset(entry)
    const nextOff = entry.nextOffset
    const knownSnapshot = [...entry.knownKeys]
    if (this.canPersist()) {
      void this.enqueuePersist(async () => {
        if (!(await this.ensureSchema())) return
        await this.db.engine.query(
          `insert into realtime.shape_stream_events (
             tenant_id, shape_key, event_offset, op, row_key, record, ts_ms, inserted_at
           )
           values ($1, $2, $3, $4, $5, $6::jsonb, $7, now())
           on conflict (tenant_id, shape_key, event_offset) do nothing`,
          [
            entry.tenantId,
            entry.definition.shape_key,
            change.offset,
            change.op,
            change.key,
            JSON.stringify(change.record),
            change.ts_ms,
          ]
        )
        await this.db.engine.query(
          `delete from realtime.shape_stream_events
           where tenant_id = $1 and shape_key = $2 and event_offset < $3`,
          [entry.tenantId, entry.definition.shape_key, minRetained]
        )
        await this.db.engine.query(
          `update realtime.shape_streams
           set next_offset = greatest(next_offset, $3),
               known_keys = $4::jsonb,
               updated_at = now()
           where tenant_id = $1 and shape_key = $2`,
          [entry.tenantId, entry.definition.shape_key, nextOff, JSON.stringify(knownSnapshot)]
        )
      })
    }

    await this.fanOutChangeToSubscribers(entry, change)
    return change
  }

  private async appendEntryDelta(
    entry: ShapeEntry,
    op: LiteShapeChangeEvent['op'],
    key: string,
    rawRecord: Record<string, unknown>
  ): Promise<LiteShapeChangeEvent> {
    const tsMs = Date.now()
    const offset = entry.nextOffset
    const coreRes = this.invokeShapeCore({
      op: 'ingest_delta',
      tenant_id: entry.tenantId,
      shape_key: entry.definition.shape_key,
      delta_op: op,
      key,
      record: rawRecord,
      ts_ms: tsMs,
      explicit_offset: offset,
    })
    if (coreRes?.ok && coreRes.event) {
      entry.knownKeys = new Set(coreRes.known_keys ?? [])
      return this.commitEmittedDelta(entry, coreRes.event)
    }

    entry.nextOffset += 1
    const projected =
      op === 'delete' ? { ...rawRecord } : projectColumns(rawRecord, entry.definition.columns)
    if (op === 'delete') {
      entry.knownKeys.delete(key)
    } else {
      entry.knownKeys.add(key)
    }

    const change: LiteShapeChangeEvent = {
      offset,
      op,
      key,
      record: projected,
      ts_ms: tsMs,
    }
    return this.commitEmittedDelta(entry, change)
  }

  /**
   * Automatically bridges a `Database` CDC trigger event (`INSERT` / `UPDATE` /
   * `DELETE`) into every matching registered Shape across tenants.
   */
  async handleCdcEvent(event: CdcEvent): Promise<void> {
    if (this.shapes.size === 0 && !this.catalogRecovered) {
      await this.start()
    }
    const matching: ShapeEntry[] = []
    for (const entry of this.shapes.values()) {
      if (
        entry.definition.schema === event.schema &&
        entry.definition.table === event.table
      ) {
        matching.push(entry)
      }
    }
    if (matching.length === 0) return

    const pkColumns = await this.resolvePrimaryKeyColumns(event.schema, event.table)
    const newKey = this.extractRowKey(event.record, pkColumns)
    const oldKey = this.extractRowKey(event.old_record, pkColumns)

    const coreCdc = this.invokeShapeCore({
      op: 'ingest_cdc',
      schema: event.schema,
      table: event.table,
      cdc_type: event.type,
      new_key: newKey,
      old_key: oldKey,
      new_record: event.record ?? null,
      old_record: event.old_record ?? null,
      ts_ms: Date.now(),
      loose_scalars: true,
    })
    if (coreCdc?.ok && Array.isArray(coreCdc.emitted)) {
      for (const item of coreCdc.emitted) {
        const entry = this.shapes.get(this.mapKey(item.tenant_id, item.shape_key))
        if (!entry) continue
        if (Array.isArray(item.known_keys)) {
          entry.knownKeys = new Set(item.known_keys)
        } else if (item.event.op === 'delete') {
          entry.knownKeys.delete(item.event.key)
        } else {
          entry.knownKeys.add(item.event.key)
        }
        await this.commitEmittedDelta(entry, item.event)
      }
      return
    }

    for (const entry of matching) {
      const whereEq = entry.definition.where_eq
      if (event.type === 'INSERT') {
        if (!event.record || !matchesWhereEq(whereEq, event.record)) continue
        if (!newKey) continue
        await this.appendEntryDelta(entry, 'insert', newKey, event.record)
      } else if (event.type === 'UPDATE') {
        const newMatches = Boolean(event.record && matchesWhereEq(whereEq, event.record))
        const oldWasKnown =
          (oldKey !== null && entry.knownKeys.has(oldKey)) ||
          (newKey !== null && entry.knownKeys.has(newKey)) ||
          Boolean(event.old_record && matchesWhereEq(whereEq, event.old_record))

        if (oldKey && newKey && oldKey !== newKey && oldWasKnown) {
          await this.appendEntryDelta(entry, 'delete', oldKey, {})
        }

        if (newMatches && newKey && event.record) {
          await this.appendEntryDelta(entry, 'update', newKey, event.record)
        } else if (!newMatches && oldWasKnown) {
          const evictKey = newKey ?? oldKey
          if (evictKey) {
            await this.appendEntryDelta(entry, 'delete', evictKey, {})
          }
        }
      } else if (event.type === 'DELETE') {
        const key = oldKey ?? newKey
        if (!key) continue
        const wasRelevant =
          entry.knownKeys.has(key) ||
          Boolean(event.old_record && matchesWhereEq(whereEq, event.old_record))
        if (!wasRelevant) continue
        await this.appendEntryDelta(entry, 'delete', key, event.old_record ?? {})
      }
    }
  }

  /**
   * Batched PK probe under subscriber's RLS context (`db.withContext(ctx)`).
   * Returns `null` when RLS does not apply (table has RLS disabled or caller
   * holds a `service_role` / `supabase_admin` bypass role), or a `Set<string>`
   * of currently visible canonical row keys for this subscriber.
   */
  private async filterVisibleKeys(
    schema: string,
    table: string,
    keys: readonly string[],
    ctx: RequestContext
  ): Promise<Set<string> | null> {
    if (this.db.engine.minimalBootstrap || bypassesRls(ctx)) return null
    const rlsTables = await this.db.getRlsTables(schema).catch(() => new Set<string>())
    if (!rlsTables.has(table)) return null
    if (keys.length === 0) return new Set<string>()

    const uniqueKeys = [...new Set(keys)]
    const pkColumns = await this.resolvePrimaryKeyColumns(schema, table)
    const keyExpr =
      pkColumns.length === 1
        ? `${quoteIdent(pkColumns[0]!)}::text`
        : `concat_ws(':', ${pkColumns.map((c) => `${quoteIdent(c)}::text`).join(', ')})`

    const sql = `select ${keyExpr} as row_key
                 from ${quoteIdent(schema)}.${quoteIdent(table)}
                 where ${keyExpr} = any($1::text[])`
    const res = await this.db.withContext(ctx, (q) => q<{ row_key: string }>(sql, [uniqueKeys]))
    return new Set(res.rows.map((r) => String(r.row_key)))
  }

  /**
   * Filters a batch of deltas under `ctx` RLS policies, maintaining
   * `knownVisibleKeys` (when stateful on WebSocket sessions) so rows moved out
   * of a subscriber's RLS scope via `UPDATE` emit a synthetic `op: "delete"`
   * (`record: {}`) eviction frame and `DELETE` frames strip sensitive
   * `old_record` attributes to `{}`.
   */
  private async filterDeltasForSubscriberRls(
    entry: ShapeEntry,
    changes: readonly LiteShapeChangeEvent[],
    ctx: RequestContext,
    knownVisibleKeys: Set<string> | null
  ): Promise<LiteShapeChangeEvent[]> {
    if (changes.length === 0) return []
    const probeCandidates: string[] = []
    for (const ch of changes) {
      if (ch.op !== 'delete' && ch.key) {
        probeCandidates.push(ch.key)
      }
    }

    const visibleKeys = await this.filterVisibleKeys(
      entry.definition.schema,
      entry.definition.table,
      probeCandidates,
      ctx
    )
    // `visibleKeys === null` means table has no RLS or subscriber bypasses RLS.
    if (visibleKeys === null) {
      return [...changes]
    }

    const recordByOffset = new Map<number, Record<string, unknown>>()
    const headerOnlyEvents = changes.map((ch) => {
      recordByOffset.set(ch.offset, ch.record)
      return {
        offset: ch.offset,
        op: ch.op,
        key: ch.key,
        record: {},
        ts_ms: ch.ts_ms,
      }
    })
    const coreFiltered = this.invokeShapeCore({
      op: 'filter_rls_deltas',
      events: headerOnlyEvents,
      allowed_keys: [...visibleKeys],
      visible_keys: knownVisibleKeys ? [...knownVisibleKeys] : null,
      seeded_from_snapshot: knownVisibleKeys !== null,
    })
    if (coreFiltered?.ok && Array.isArray(coreFiltered.events)) {
      if (knownVisibleKeys !== null && Array.isArray(coreFiltered.visible_keys)) {
        knownVisibleKeys.clear()
        for (const k of coreFiltered.visible_keys) {
          knownVisibleKeys.add(k)
        }
      }
      return coreFiltered.events.map((ev) =>
        ev.op === 'delete'
          ? ev
          : { ...ev, record: recordByOffset.get(ev.offset) ?? ev.record }
      )
    }

    const out: LiteShapeChangeEvent[] = []
    for (const ch of changes) {
      if (ch.op === 'delete') {
        if (knownVisibleKeys !== null) {
          if (knownVisibleKeys.delete(ch.key)) {
            out.push({
              offset: ch.offset,
              op: 'delete',
              key: ch.key,
              record: {},
              ts_ms: ch.ts_ms,
            })
          }
        } else {
          out.push({
            offset: ch.offset,
            op: 'delete',
            key: ch.key,
            record: {},
            ts_ms: ch.ts_ms,
          })
        }
      } else if (visibleKeys.has(ch.key)) {
        knownVisibleKeys?.add(ch.key)
        out.push(ch)
      } else if (
        (knownVisibleKeys !== null && knownVisibleKeys.delete(ch.key)) ||
        (knownVisibleKeys === null && ch.op !== 'insert')
      ) {
        out.push({
          offset: ch.offset,
          op: 'delete',
          key: ch.key,
          record: {},
          ts_ms: ch.ts_ms,
        })
      }
    }
    return out
  }

  private async fanOutChangeToSubscribers(
    entry: ShapeEntry,
    change: LiteShapeChangeEvent
  ): Promise<void> {
    if (entry.subscribers.size === 0) return
    for (const sub of [...entry.subscribers]) {
      if (sub.closed) {
        entry.subscribers.delete(sub)
        continue
      }
      if (!sub.ready) {
        sub.pendingLiveQueue.push(change)
        continue
      }
      try {
        const filtered = await this.filterDeltasForSubscriberRls(
          entry,
          [change],
          sub.ctx,
          sub.visibleKeys
        )
        for (const ev of filtered) {
          if (sub.closed) break
          sub.socket.send(JSON.stringify({ event: 'shape_change', change: ev }))
        }
      } catch {
        // Drop broken subscriber cleanly
        sub.closed = true
        entry.subscribers.delete(sub)
      }
    }
  }

  private sweepExpiredLeases(nowMs: number = Date.now()): void {
    for (const [id, lease] of this.snapshotLeases.entries()) {
      if (lease.expiresAtMs <= nowMs) {
        this.snapshotLeases.delete(id)
      }
    }
  }

  private storeSnapshotLease(lease: HeldSnapshotLease): void {
    this.sweepExpiredLeases()
    const tenantLeases: HeldSnapshotLease[] = []
    for (const item of this.snapshotLeases.values()) {
      if (item.tenantId === lease.tenantId) tenantLeases.push(item)
    }
    if (tenantLeases.length >= MAX_HELD_LEASES_PER_TENANT) {
      tenantLeases.sort((a, b) => a.expiresAtMs - b.expiresAtMs)
      const oldest = tenantLeases[0]
      if (oldest) this.snapshotLeases.delete(oldest.snapshotId)
    }
    this.snapshotLeases.set(lease.snapshotId, lease)
  }

  /**
   * Captures a consistent, RLS-isolated (`db.withContext`) point-in-time table
   * snapshot aligned with `entry.nextOffset - 1` and `pg_current_wal_lsn()`.
   */
  private async captureConsistentTableSnapshot(
    entry: ShapeEntry,
    ctx: RequestContext,
    filterOverride?: { column: string; value: unknown } | null
  ): Promise<{
    cutoverOffset: number
    lsn: string | undefined
    rlsRole: string | undefined
    rlsEnabled: boolean
    rows: LiteShapeSnapshotRow[]
    truncated: boolean
  }> {
    const schema = entry.definition.schema
    const table = entry.definition.table
    const info = await this.db.getSchemaInfo(schema)
    const tableInfo = info.tables.get(table)
    if (!tableInfo) {
      throw new LiteShapeError(`Relation '${schema}.${table}' does not exist`, 404)
    }

    const pkColumns =
      tableInfo.primaryKey.length > 0
        ? tableInfo.primaryKey
        : tableInfo.columns[0]
          ? [tableInfo.columns[0].name]
          : []
    if (pkColumns.length === 0) {
      throw new LiteShapeError(`Relation '${schema}.${table}' has no columns to key by`, 400)
    }

    const requestedCols =
      entry.definition.columns.length > 0
        ? entry.definition.columns
        : tableInfo.columns.map((c) => c.name)
    for (const col of requestedCols) {
      if (!tableInfo.columns.some((c) => c.name === col)) {
        throw new LiteShapeError(
          `Projected column '${col}' does not exist on '${schema}.${table}'`,
          400
        )
      }
    }

    const effectiveWhereEq: Record<string, unknown> = { ...entry.definition.where_eq }
    if (filterOverride) {
      effectiveWhereEq[filterOverride.column] = filterOverride.value
    }
    for (const col of Object.keys(effectiveWhereEq)) {
      if (!tableInfo.columns.some((c) => c.name === col)) {
        throw new LiteShapeError(
          `Filter column '${col}' does not exist on '${schema}.${table}'`,
          400
        )
      }
    }

    const rlsTables = this.db.engine.minimalBootstrap
      ? new Set<string>()
      : await this.db.getRlsTables(schema).catch(() => new Set<string>())
    const rlsEnabled = rlsTables.has(table)
    const useRls = rlsEnabled && !bypassesRls(ctx)

    // Cutover offset right before executing the transactional snapshot query:
    // any concurrent/subsequent CDC delta gets `offset > cutoverOffset`.
    const cutoverOffset = Math.max(0, entry.nextOffset - 1)

    const keyExpr =
      pkColumns.length === 1
        ? `${quoteIdent(pkColumns[0]!)}::text`
        : `concat_ws(':', ${pkColumns.map((c) => `${quoteIdent(c)}::text`).join(', ')})`

    // PostgreSQL 18 `JSON_OBJECT('col': "col", ... RETURNING jsonb)` projection
    const jsonPairs = requestedCols
      .map((c) => `'${c.replaceAll("'", "''")}': ${quoteIdent(c)}`)
      .join(', ')
    const recordExpr = `json_object(${jsonPairs} returning jsonb)`

    const whereClauses: string[] = []
    const params: unknown[] = []
    for (const [col, val] of Object.entries(effectiveWhereEq)) {
      if (val === null) {
        whereClauses.push(`${quoteIdent(col)} is null`)
      } else {
        params.push(String(val))
        whereClauses.push(`${quoteIdent(col)}::text = $${params.length}`)
      }
    }
    const whereSql = whereClauses.length > 0 ? `where ${whereClauses.join(' and ')}` : ''
    const orderSql = pkColumns.map((c) => `${quoteIdent(c)} asc`).join(', ')
    params.push(MAX_FROZEN_SNAPSHOT_ROWS + 1)
    const limitParam = `$${params.length}`

    const querySql = `
      select ${keyExpr} as row_key,
             ${recordExpr} as record
      from ${quoteIdent(schema)}.${quoteIdent(table)}
      ${whereSql}
      order by ${orderSql}
      limit ${limitParam}
    `

    const runSnapshotQueries = async (
      q: Querier
    ): Promise<{ lsn: string | undefined; rows: LiteShapeSnapshotRow[]; truncated: boolean }> => {
      let lsn: string | undefined
      if (!this.db.engine.minimalBootstrap) {
        const lsnRes = await q<{ lsn: string }>(`select pg_current_wal_lsn()::text as lsn`).catch(
          () => ({ rows: [] as Array<{ lsn: string }> })
        )
        lsn = lsnRes.rows[0]?.lsn
      }

      const dataRes = await q<{ row_key: string; record: Record<string, unknown> | string }>(
        querySql,
        params
      )
      const truncated = dataRes.rows.length > MAX_FROZEN_SNAPSHOT_ROWS
      const slice = truncated ? dataRes.rows.slice(0, MAX_FROZEN_SNAPSHOT_ROWS) : dataRes.rows
      const rows: LiteShapeSnapshotRow[] = slice.map((r) => ({
        key: String(r.row_key),
        record:
          typeof r.record === 'string'
            ? (JSON.parse(r.record) as Record<string, unknown>)
            : (r.record ?? {}),
      }))
      return { lsn, rows, truncated }
    }

    const { lsn, rows, truncated } = useRls
      ? await this.db.withContext(ctx, runSnapshotQueries)
      : await this.db.transaction(runSnapshotQueries)

    for (const r of rows) {
      entry.knownKeys.add(r.key)
    }
    if (rows.length > 0) {
      this.invokeShapeCore({
        op: 'seed_known_keys',
        tenant_id: entry.tenantId,
        shape_key: entry.definition.shape_key,
        keys: rows.map((r) => r.key),
      })
    }

    return {
      cutoverOffset,
      lsn,
      rlsRole: rlsEnabled ? ctx.role : undefined,
      rlsEnabled,
      rows,
      truncated,
    }
  }

  /**
   * Produces one keyset-paginated `LiteShapeSnapshotPayload` page (creating or
   * continuing a `HeldSnapshotLease` when multiple chunks are required).
   */
  private async readSnapshotPage(
    entry: ShapeEntry,
    ctx: RequestContext,
    input: {
      mode: 'initial' | 'refetch'
      limit?: number | undefined
      cursor?: string | null | undefined
      snapshotId?: string | null | undefined
      chunkIndex?: number | undefined
      filterValue?: string | null | undefined
    }
  ): Promise<{
    payload: LiteShapeSnapshotPayload
    allSnapshotKeys: Set<string> | null
    rlsEnabled: boolean
  }> {
    this.sweepExpiredLeases()
    const pageLimit = clampInt(input.limit, DEFAULT_SNAPSHOT_LIMIT, 1, MAX_SNAPSHOT_LIMIT)
    const fingerprint = rlsFingerprintFor(ctx)

    if (input.snapshotId || input.cursor) {
      if (!input.snapshotId || !input.cursor) {
        throw new LiteShapeError(
          'Continuation requests require both snapshot_id and cursor',
          400
        )
      }
      const lease = this.snapshotLeases.get(input.snapshotId)
      if (!lease) {
        throw new LiteShapeError(
          `Snapshot lease '${input.snapshotId}' expired or does not exist`,
          410
        )
      }
      if (lease.tenantId !== entry.tenantId || lease.shapeKey !== entry.definition.shape_key) {
        throw new LiteShapeError('Snapshot lease does not match tenant/shape', 400)
      }
      if (lease.rlsFingerprint !== fingerprint) {
        throw new LiteShapeError(
          'Snapshot lease belongs to a different subscriber RLS context',
          403
        )
      }

      const decoded = this.decodeSnapshotCursor(input.cursor)
      const startIndex = decoded.i
      const pageRows = lease.rows.slice(startIndex, startIndex + pageLimit)
      const nextIndex = startIndex + pageRows.length
      const hasMore = nextIndex < lease.rows.length
      lease.expiresAtMs = Date.now() + SNAPSHOT_LEASE_TTL_MS

      if (!hasMore) {
        this.snapshotLeases.delete(lease.snapshotId)
      }

      const lastRow = pageRows[pageRows.length - 1]
      const payload: LiteShapeSnapshotPayload = {
        mode: input.mode,
        offset: lease.cutoverOffset,
        ...(lease.lsn ? { lsn: lease.lsn } : {}),
        ...(lease.rlsRole ? { rls_role: lease.rlsRole } : {}),
        row_count: pageRows.length,
        truncated: hasMore || lease.truncated,
        chunk_index: input.chunkIndex ?? Math.floor(startIndex / pageLimit),
        has_more: hasMore,
        ...(hasMore && lastRow
          ? {
              next_cursor: this.encodeSnapshotCursor(nextIndex, lastRow.key),
              snapshot_id: lease.snapshotId,
            }
          : {}),
        rows: pageRows,
      }
      return {
        payload,
        allSnapshotKeys: !hasMore ? new Set(lease.rows.map((r) => r.key)) : null,
        rlsEnabled: Boolean(lease.rlsRole),
      }
    }

    let filterOverride: { column: string; value: unknown } | null = null
    if (input.filterValue !== undefined && input.filterValue !== null && input.filterValue !== '') {
      if (!entry.definition.filter_column) {
        throw new LiteShapeError(
          `Shape '${entry.definition.shape_key}' does not declare a filter_column`,
          400
        )
      }
      filterOverride = { column: entry.definition.filter_column, value: input.filterValue }
    }

    const captured = await this.captureConsistentTableSnapshot(entry, ctx, filterOverride)
    const pageRows = captured.rows.slice(0, pageLimit)
    const hasMore = captured.rows.length > pageLimit
    let snapshotId: string | undefined
    let nextCursor: string | undefined

    if (hasMore) {
      snapshotId = `lite-snap-${crypto.randomUUID()}`
      const lastRow = pageRows[pageRows.length - 1]!
      nextCursor = this.encodeSnapshotCursor(pageRows.length, lastRow.key)
      this.storeSnapshotLease({
        snapshotId,
        tenantId: entry.tenantId,
        shapeKey: entry.definition.shape_key,
        rlsFingerprint: fingerprint,
        rlsRole: captured.rlsRole,
        lsn: captured.lsn,
        cutoverOffset: captured.cutoverOffset,
        rows: captured.rows,
        truncated: captured.truncated,
        expiresAtMs: Date.now() + SNAPSHOT_LEASE_TTL_MS,
      })
    }

    const payload: LiteShapeSnapshotPayload = {
      mode: input.mode,
      offset: captured.cutoverOffset,
      ...(captured.lsn ? { lsn: captured.lsn } : {}),
      ...(captured.rlsRole ? { rls_role: captured.rlsRole } : {}),
      row_count: pageRows.length,
      truncated: hasMore || captured.truncated,
      chunk_index: input.chunkIndex ?? 0,
      has_more: hasMore,
      ...(hasMore && nextCursor && snapshotId
        ? { next_cursor: nextCursor, snapshot_id: snapshotId }
        : {}),
      rows: pageRows,
    }
    return {
      payload,
      allSnapshotKeys: new Set(captured.rows.map((r) => r.key)),
      rlsEnabled: captured.rlsEnabled,
    }
  }

  /**
   * HTTP `/snapshot` handler: returns one page of an RLS-isolated consistent
   * snapshot plus any post-snapshot RLS-filtered WAL deltas on the final page.
   */
  async snapshotShape(
    tenantId: string,
    rawShapeKey: string,
    ctx: RequestContext,
    query: {
      limit?: number
      cursor?: string | null
      snapshot_id?: string | null
      chunk_index?: number
      filter_value?: string | null
    } = {}
  ): Promise<LiteShapePullResponse> {
    await this.start()
    const entry = this.getShapeOrThrow(tenantId, rawShapeKey)
    const { payload, allSnapshotKeys, rlsEnabled } = await this.readSnapshotPage(entry, ctx, {
      mode: 'initial',
      limit: query.limit,
      cursor: query.cursor,
      snapshotId: query.snapshot_id,
      chunkIndex: query.chunk_index,
      filterValue: query.filter_value,
    })

    let changes: LiteShapeChangeEvent[] = []
    let nextOffset = payload.offset
    if (!payload.has_more) {
      const postRaw = entry.events.filter((ev) => ev.offset > payload.offset)
      const knownVisible =
        rlsEnabled && !bypassesRls(ctx) && allSnapshotKeys ? new Set(allSnapshotKeys) : null
      changes = await this.filterDeltasForSubscriberRls(entry, postRaw, ctx, knownVisible)
      const maxEventOff = postRaw.length > 0 ? postRaw[postRaw.length - 1]!.offset : payload.offset
      nextOffset = Math.max(payload.offset, maxEventOff, entry.nextOffset - 1)
    }

    const directive = computeCacheDirective(payload, false)
    return {
      shape_key: entry.definition.shape_key,
      engine: 'realtime',
      next_offset: nextOffset,
      min_retained_offset: this.minRetainedOffset(entry),
      must_refetch: false,
      up_to_date: !payload.has_more,
      cache_action: directive.cache_action,
      recovered_via_snapshot: directive.recovered_via_snapshot,
      snapshot: payload,
      changes,
    }
  }

  /**
   * HTTP `/pull` handler: returns initial snapshot (`offset = 0`), automatic
   * `must_refetch` recovery snapshot (`offset < min_retained_offset`), or
   * RLS-filtered incremental deltas (`offset > 0`).
   */
  async pullShape(
    tenantId: string,
    rawShapeKey: string,
    ctx: RequestContext,
    query: {
      offset?: number
      limit?: number
      snapshot?: LiteShapeSnapshotMode
      snapshot_limit?: number
      snapshot_cursor?: string | null
      snapshot_id?: string | null
      filter_value?: string | null
    } = {}
  ): Promise<LiteShapePullResponse> {
    await this.start()
    const entry = this.getShapeOrThrow(tenantId, rawShapeKey)
    const sinceOffset = Math.max(0, Math.trunc(query.offset ?? 0))
    const deltaLimit = clampInt(query.limit, 500, 1, 5_000)
    const snapshotMode: LiteShapeSnapshotMode = query.snapshot ?? 'auto'
    const minRetained = this.minRetainedOffset(entry)
    const mustRefetch = sinceOffset > 0 && sinceOffset < minRetained

    const shouldSnapshot =
      Boolean(query.snapshot_id) ||
      snapshotMode === 'always' ||
      (snapshotMode === 'auto' && (sinceOffset === 0 || mustRefetch))

    if (shouldSnapshot) {
      const mode: 'initial' | 'refetch' = mustRefetch ? 'refetch' : 'initial'
      const { payload, allSnapshotKeys, rlsEnabled } = await this.readSnapshotPage(entry, ctx, {
        mode,
        limit: query.snapshot_limit ?? query.limit,
        cursor: query.snapshot_cursor,
        snapshotId: query.snapshot_id,
        filterValue: query.filter_value,
      })

      let changes: LiteShapeChangeEvent[] = []
      let nextOffset = payload.offset
      let upToDate = false
      if (!payload.has_more) {
        const postAll = entry.events.filter((ev) => ev.offset > payload.offset)
        const postSlice = postAll.slice(0, deltaLimit)
        upToDate = postAll.length <= deltaLimit
        const knownVisible =
          rlsEnabled && !bypassesRls(ctx) && allSnapshotKeys ? new Set(allSnapshotKeys) : null
        changes = await this.filterDeltasForSubscriberRls(entry, postSlice, ctx, knownVisible)
        nextOffset =
          postSlice.length > 0
            ? postSlice[postSlice.length - 1]!.offset
            : Math.max(payload.offset, entry.nextOffset - 1)
      }

      const directive = computeCacheDirective(payload, mustRefetch)
      return {
        shape_key: entry.definition.shape_key,
        engine: 'realtime',
        next_offset: nextOffset,
        min_retained_offset: minRetained,
        must_refetch: mustRefetch,
        up_to_date: upToDate,
        cache_action: directive.cache_action,
        recovered_via_snapshot: directive.recovered_via_snapshot,
        snapshot: payload,
        changes,
      }
    }

    if (mustRefetch) {
      return {
        shape_key: entry.definition.shape_key,
        engine: 'realtime',
        next_offset: entry.nextOffset - 1,
        min_retained_offset: minRetained,
        must_refetch: true,
        up_to_date: false,
        cache_action: 'append',
        recovered_via_snapshot: false,
        changes: [],
      }
    }

    const rawDeltas = entry.events.filter((ev) => ev.offset > sinceOffset)
    const slice = rawDeltas.slice(0, deltaLimit)
    const upToDate = rawDeltas.length <= deltaLimit
    const filtered = await this.filterDeltasForSubscriberRls(entry, slice, ctx, null)
    const nextOffset =
      slice.length > 0
        ? slice[slice.length - 1]!.offset
        : Math.max(sinceOffset, entry.nextOffset - 1)

    return {
      shape_key: entry.definition.shape_key,
      engine: 'realtime',
      next_offset: nextOffset,
      min_retained_offset: minRetained,
      must_refetch: false,
      up_to_date: upToDate,
      cache_action: 'append',
      recovered_via_snapshot: false,
      changes: filtered,
    }
  }

  /**
   * Attaches a WebSocket or in-process `RealtimeSocketLike` subscriber to
   * `/realtime/v1/shapes/:tenant/:shape`, streaming RLS-isolated multi-chunk
   * `shape_snapshot` frames, backlog `shape_change` deltas, `shape_up_to_date`,
   * and live CDC deltas (with ownership-transfer `delete` eviction).
   */
  connectShape(
    socket: RealtimeSocketLike,
    params: LiteShapeConnectParams
  ): { onMessage: (data: string | Uint8Array) => void; onClose: () => void } {
    const sub: ShapeSubscriber = {
      id: this.subscriberSeq++,
      socket,
      ctx: params.ctx,
      visibleKeys: null,
      ready: false,
      pendingLiveQueue: [],
      closed: false,
    }

    let attachedEntry: ShapeEntry | null = null

    void (async () => {
      try {
        await this.start()
        const entry = this.getShapeOrThrow(params.tenantId, params.shapeKey)
        attachedEntry = entry
        entry.subscribers.add(sub)

        const requestedOffset = Math.max(0, Math.trunc(params.offset ?? 0))
        const snapshotMode: LiteShapeSnapshotMode = params.snapshot ?? 'auto'
        const chunkSize = clampInt(params.chunkSize, DEFAULT_WS_CHUNK_SIZE, 1, MAX_SNAPSHOT_LIMIT)
        const minRetained = this.minRetainedOffset(entry)
        const mustRefetch = requestedOffset > 0 && requestedOffset < minRetained

        const rlsTables = this.db.engine.minimalBootstrap
          ? new Set<string>()
          : await this.db.getRlsTables(entry.definition.schema).catch(() => new Set<string>())
        const rlsEnabled = rlsTables.has(entry.definition.table)
        const enforceRls = rlsEnabled && !bypassesRls(params.ctx)

        const wantSnapshot =
          snapshotMode === 'always' ||
          (snapshotMode === 'auto' && (requestedOffset === 0 || mustRefetch))

        let highWaterOffset = requestedOffset
        let recoveredViaSnapshot = false

        if (wantSnapshot) {
          const captured = await this.captureConsistentTableSnapshot(entry, params.ctx)
          if (sub.closed) return

          const effectiveRows =
            params.snapshotLimit !== undefined
              ? captured.rows.slice(0, clampInt(params.snapshotLimit, DEFAULT_SNAPSHOT_LIMIT, 1, MAX_FROZEN_SNAPSHOT_ROWS))
              : captured.rows
          const wasTruncated =
            captured.truncated ||
            (params.snapshotLimit !== undefined && captured.rows.length > effectiveRows.length)

          if (enforceRls) {
            sub.visibleKeys = new Set(effectiveRows.map((r) => r.key))
          }

          const totalChunks = Math.max(1, Math.ceil(effectiveRows.length / chunkSize))
          const mode: 'initial' | 'refetch' = mustRefetch ? 'refetch' : 'initial'
          recoveredViaSnapshot = mustRefetch

          for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx += 1) {
            if (sub.closed) return
            const slice = effectiveRows.slice(
              chunkIdx * chunkSize,
              (chunkIdx + 1) * chunkSize
            )
            const hasMore = chunkIdx + 1 < totalChunks
            socket.send(
              JSON.stringify({
                event: 'shape_snapshot',
                shape_key: entry.definition.shape_key,
                mode,
                ...(mustRefetch ? { must_refetch: true, requested_offset: requestedOffset } : {}),
                offset: captured.cutoverOffset,
                ...(captured.lsn ? { lsn: captured.lsn } : {}),
                ...(captured.rlsRole ? { rls_role: captured.rlsRole } : {}),
                chunk_index: chunkIdx,
                has_more: hasMore,
                row_count: slice.length,
                truncated: hasMore || wasTruncated,
                rows: slice,
              })
            )
          }
          highWaterOffset = captured.cutoverOffset
        } else if (mustRefetch) {
          socket.send(
            JSON.stringify({
              event: 'shape_offset_expired',
              shape_key: entry.definition.shape_key,
              requested_offset: requestedOffset,
              next_offset: Math.max(0, entry.nextOffset - 1),
            })
          )
          highWaterOffset = Math.max(0, entry.nextOffset - 1)
          if (enforceRls) {
            const snap = await this.captureConsistentTableSnapshot(entry, params.ctx)
            sub.visibleKeys = new Set(snap.rows.map((r) => r.key))
          }
        }

        // Replay retained backlog deltas strictly newer than `highWaterOffset`.
        // When resuming from `offset > 0` without a snapshot (`sub.visibleKeys === null`),
        // pass `null` first so offline ownership-transfer UPDATEs emit synthetic `delete`
        // tombstones, then seed `sub.visibleKeys` for subsequent live CDC fan-out!
        const backlog = entry.events.filter((ev) => ev.offset > highWaterOffset)
        if (backlog.length > 0) {
          const filteredBacklog = await this.filterDeltasForSubscriberRls(
            entry,
            backlog,
            params.ctx,
            sub.visibleKeys
          )
          for (const ev of filteredBacklog) {
            if (sub.closed) return
            socket.send(JSON.stringify({ event: 'shape_change', change: ev }))
          }
          highWaterOffset = backlog[backlog.length - 1]!.offset
        } else {
          highWaterOffset = Math.max(highWaterOffset, entry.nextOffset - 1)
        }

        if (enforceRls && sub.visibleKeys === null) {
          const snap = await this.captureConsistentTableSnapshot(entry, params.ctx)
          sub.visibleKeys = new Set(snap.rows.map((r) => r.key))
        }

        // Drain any live CDC events queued while initial snapshot + backlog were streaming
        while (sub.pendingLiveQueue.length > 0) {
          const queued = sub.pendingLiveQueue.splice(0, sub.pendingLiveQueue.length)
          const unseen = queued.filter((ev) => ev.offset > highWaterOffset)
          if (unseen.length > 0) {
            const filteredQueued = await this.filterDeltasForSubscriberRls(
              entry,
              unseen,
              params.ctx,
              sub.visibleKeys
            )
            for (const ev of filteredQueued) {
              if (sub.closed) return
              socket.send(JSON.stringify({ event: 'shape_change', change: ev }))
            }
            highWaterOffset = unseen[unseen.length - 1]!.offset
          }
        }

        sub.ready = true
        if (!sub.closed) {
          socket.send(
            JSON.stringify({
              event: 'shape_up_to_date',
              shape_key: entry.definition.shape_key,
              offset: highWaterOffset,
              must_refetch: false,
              ...(recoveredViaSnapshot ? { recovered_via_snapshot: true } : {}),
            })
          )
        }
      } catch (err) {
        if (!sub.closed) {
          sub.closed = true
          attachedEntry?.subscribers.delete(sub)
          const code = err instanceof LiteShapeError && err.status === 404 ? 4404 : 1011
          const reason = err instanceof Error ? err.message.slice(0, 120) : 'shape stream error'
          try {
            socket.close(code, reason)
          } catch {
            // ignore
          }
        }
      }
    })()

    return {
      onMessage: () => {
        // Shape streams are server-push; client keepalive pings need no response frame.
      },
      onClose: () => {
        sub.closed = true
        attachedEntry?.subscribers.delete(sub)
      },
    }
  }
}
