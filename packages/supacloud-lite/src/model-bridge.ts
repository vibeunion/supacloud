import { timingSafeEqual } from 'node:crypto'
import { COMMAND_RECEIPT_SQL } from '@supacloud/db'
import { isNetworkExposed } from './runtime/security.js'
import type { Database, Querier } from './runtime/db/database.js'
import type { RuntimeMode } from './runtime/functions/profile.js'

const MODEL_TX_PATH = '/_supacloud/control/model-tx'
const SAFE_PG_IDENTIFIER = /^[a-z_][a-z0-9_]*$/
const SAFE_SHA256_HEX = /^[a-f0-9]{64}$/
const DEFAULT_TX_IDLE_MS = 15_000

export interface LiteModelBridgeIdentity {
  readonly actorId: string
  readonly tenantId: string
  readonly email?: string
  readonly permissions?: readonly string[]
}

export interface LiteModelBridgeOptions {
  readonly db: Database
  readonly host: string
  readonly runtimeMode?: RuntimeMode
  readonly token: string
  readonly txIdleTimeoutMs?: number
}

export interface LiteModelBridgeHandler {
  (request: Request): Promise<Response | null>
  dispose(): Promise<void>
}

interface ColumnMeta {
  readonly columnName: string
  readonly camelName: string
  readonly dataType: string
  readonly udtName: string
}

interface TableMeta {
  readonly tableName: string
  readonly columns: readonly ColumnMeta[]
  readonly byColumn: ReadonlyMap<string, ColumnMeta>
  readonly byCamel: ReadonlyMap<string, ColumnMeta>
}

interface ActiveTxEntry {
  readonly txId: string
  readonly identity: LiteModelBridgeIdentity
  readonly querier: Querier
  readonly roleToRestore: string | null
  busy: Promise<void>
  timer: ReturnType<typeof setTimeout> | null
  resolveTx: () => void
  rejectTx: (reason: Error) => void
  donePromise: Promise<void>
  settled: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function bearerMatches(header: string | null, expectedToken: string): boolean {
  if (!header || !header.toLowerCase().startsWith('bearer ')) return false
  const candidate = header.slice(7).trim()
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  if (a.length !== b.length || a.length === 0) return false
  return timingSafeEqual(a, b)
}

function quoteIdent(ident: string): string {
  if (!SAFE_PG_IDENTIFIER.test(ident)) {
    throw new Error(`Invalid PostgreSQL identifier: ${ident}`)
  }
  return `"${ident}"`
}

function toSnakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

function toCamelCase(value: string): string {
  return value.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())
}

function pluralizeSnake(snake: string): string[] {
  const candidates = [snake]
  if (snake.endsWith('y') && !/[aeiou]y$/.test(snake)) {
    candidates.push(`${snake.slice(0, -1)}ies`)
  } else if (/(s|x|z|ch|sh)$/.test(snake)) {
    candidates.push(`${snake}es`)
  }
  candidates.push(`${snake}s`)
  candidates.push(`model_${snake}s`)
  return [...new Set(candidates)]
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function parseIdentity(raw: unknown): LiteModelBridgeIdentity {
  if (!isRecord(raw)) throw new Error('Expected identity object')
  const actorId = raw['actorId']
  const tenantId = raw['tenantId']
  if (typeof actorId !== 'string' || !actorId.trim() || typeof tenantId !== 'string' || !tenantId.trim()) {
    throw new Error('identity.actorId and identity.tenantId are required')
  }
  const email = typeof raw['email'] === 'string' && raw['email'].trim() ? raw['email'].trim() : undefined
  const permissions = Array.isArray(raw['permissions'])
    ? raw['permissions'].filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    actorId: actorId.trim(),
    tenantId: tenantId.trim(),
    ...(email ? { email } : {}),
    ...(permissions ? { permissions } : {}),
  }
}

function buildClaimsJson(identity: LiteModelBridgeIdentity): string {
  return JSON.stringify({
    id: identity.actorId,
    sub: identity.actorId,
    role: 'authenticated',
    aud: 'authenticated',
    tenantId: identity.tenantId,
    tenant_id: identity.tenantId,
    ...(identity.email ? { email: identity.email } : {}),
    app_metadata: {
      tenantId: identity.tenantId,
      tenant_id: identity.tenantId,
      permissions: identity.permissions ?? [],
    },
  })
}

function normalizeSqlValue(value: unknown, meta?: ColumnMeta): unknown {
  if (value === undefined) return undefined
  if (value === null) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'bigint') return Number(value)
  if (meta && (meta.dataType === 'integer' || meta.dataType === 'smallint')) {
    if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number.parseInt(value, 10)
  }
  if (meta && (meta.dataType === 'double precision' || meta.dataType === 'real' || meta.dataType === 'numeric')) {
    if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  }
  if (meta && meta.dataType === 'boolean') {
    if (value === 't' || value === 'true') return true
    if (value === 'f' || value === 'false') return false
  }
  return value
}

function rowToCamel(row: Record<string, unknown>, meta: TableMeta): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [colName, rawVal] of Object.entries(row)) {
    const colMeta = meta.byColumn.get(colName)
    const key = colMeta?.camelName ?? toCamelCase(colName)
    out[key] = normalizeSqlValue(rawVal, colMeta)
  }
  return out
}

function serializeParamValue(value: unknown, meta: ColumnMeta): unknown {
  if (value === null || value === undefined) return null
  if (meta.dataType === 'jsonb' || meta.dataType === 'json') {
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  if (meta.dataType === 'ARRAY' && Array.isArray(value)) {
    return value
  }
  return value
}

type WherePredicate =
  | { col: ColumnMeta; op: 'eq' | 'null' | 'in'; value?: unknown }
  | { col: ColumnMeta; op: 'contains'; value: string; insensitive: boolean }

function compileWhereExpr(where: unknown, meta: TableMeta, params: unknown[]): string {
  if (where === undefined || where === null) return ''
  if (!isRecord(where)) throw new Error('Invalid where clause')
  const parts: string[] = []
  for (const [key, val] of Object.entries(where)) {
    if (val === undefined) continue
    if (key === 'OR') {
      if (!Array.isArray(val)) throw new Error('OR where filter must be an array')
      const branches = val
        .map((branch) => compileWhereExpr(branch, meta, params))
        .filter((sql) => sql.length > 0)
      if (branches.length === 1) {
        parts.push(`(${branches[0]})`)
      } else if (branches.length > 1) {
        parts.push(`(${branches.map((b) => `(${b})`).join(' OR ')})`)
      }
      continue
    }
    const directCol = meta.byCamel.get(key) ?? meta.byColumn.get(key)
    if (directCol) {
      const quoted = quoteIdent(directCol.columnName)
      if (val === null) {
        parts.push(`${quoted} IS NULL`)
      } else if (isRecord(val)) {
        if (Object.hasOwn(val, 'equals')) {
          const eqVal = val['equals']
          if (eqVal === null) {
            parts.push(`${quoted} IS NULL`)
          } else {
            params.push(serializeParamValue(eqVal, directCol))
            parts.push(`${quoted} = $${params.length}`)
          }
        } else if (Array.isArray(val['in'])) {
          const list = val['in']
          if (list.length === 0) {
            parts.push('FALSE')
          } else {
            const placeholders = list.map((item) => {
              params.push(serializeParamValue(item, directCol))
              return `$${params.length}`
            })
            parts.push(`${quoted} IN (${placeholders.join(', ')})`)
          }
        } else if (typeof val['contains'] === 'string') {
          const escaped = val['contains'].replace(/[\\%_]/g, (m) => `\\${m}`)
          params.push(`%${escaped}%`)
          const op = val['mode'] === 'insensitive' ? 'ILIKE' : 'LIKE'
          parts.push(`CAST(${quoted} AS TEXT) ${op} $${params.length} ESCAPE '\\'`)
        } else {
          throw new Error(`Unsupported where operator on ${key}`)
        }
      } else {
        params.push(serializeParamValue(val, directCol))
        parts.push(`${quoted} = $${params.length}`)
      }
      continue
    }
    // Prisma/ZenStack compound unique key such as { tenantId_id: { tenantId, id } }
    if (key.includes('_') && isRecord(val)) {
      const nestedSql = compileWhereExpr(val, meta, params)
      if (nestedSql) parts.push(nestedSql)
      continue
    }
    throw new Error(`Unknown column in where clause: ${key}`)
  }
  return parts.join(' AND ')
}

function buildWhereSql(
  where: unknown,
  meta: TableMeta,
  params: unknown[],
): string {
  const sql = compileWhereExpr(where, meta, params)
  return sql ? ` WHERE ${sql}` : ''
}

function buildOrderBySql(orderBy: unknown, meta: TableMeta): string {
  if (orderBy === undefined || orderBy === null) return ''
  const entries = Array.isArray(orderBy) ? orderBy : [orderBy]
  const clauses: string[] = []
  for (const item of entries) {
    if (!isRecord(item)) throw new Error('Invalid orderBy entry')
    for (const [key, dirRaw] of Object.entries(item)) {
      const col = meta.byCamel.get(key) ?? meta.byColumn.get(key)
      if (!col) throw new Error(`Unknown orderBy column: ${key}`)
      const dir = String(dirRaw ?? 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC'
      clauses.push(`${quoteIdent(col.columnName)} ${dir}`)
    }
  }
  return clauses.length > 0 ? ` ORDER BY ${clauses.join(', ')}` : ''
}

export function createLiteModelBridgeHandler(options: LiteModelBridgeOptions): LiteModelBridgeHandler {
  const { db, host, token } = options
  const txIdleTimeoutMs = options.txIdleTimeoutMs ?? DEFAULT_TX_IDLE_MS
  const activeTxs = new Map<string, ActiveTxEntry>()
  const tableCache = new Map<string, TableMeta>()
  let ledgerReady = false
  let authenticatedRoleExists: boolean | null = null

  async function ensureLedgerInstalled(): Promise<void> {
    if (ledgerReady) return
    await db.exec(COMMAND_RECEIPT_SQL)
    ledgerReady = true
  }

  async function hasAuthenticatedRole(q: Querier): Promise<boolean> {
    if (authenticatedRoleExists !== null) return authenticatedRoleExists
    const res = await q<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') AS exists`,
    )
    authenticatedRoleExists = res.rows[0]?.exists === true
    return authenticatedRoleExists
  }

  async function resolveTableMeta(q: Querier, rawModel: string, forceRefresh = false): Promise<TableMeta> {
    const model = rawModel.trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(model)) {
      throw new Error(`Invalid model name: ${rawModel}`)
    }
    const cached = forceRefresh ? undefined : tableCache.get(model)
    if (cached) return cached

    const candidates = pluralizeSnake(toSnakeCase(model))
    if (model.toLowerCase() !== model) {
      candidates.unshift(model)
    }
    const tableRes = await q<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    )
    const available = new Set(tableRes.rows.map((r) => r.table_name))
    const matched = candidates.find((c) => available.has(c))
    if (!matched || !SAFE_PG_IDENTIFIER.test(matched)) {
      throw new Error(`Unknown model table for "${rawModel}" (tried: ${candidates.join(', ')})`)
    }

    const colRes = await q<{ column_name: string; data_type: string; udt_name: string }>(
      `SELECT column_name, data_type, udt_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1
       ORDER BY ordinal_position`,
      [matched],
    )
    const columns: ColumnMeta[] = []
    const byColumn = new Map<string, ColumnMeta>()
    const byCamel = new Map<string, ColumnMeta>()
    for (const row of colRes.rows) {
      if (!SAFE_PG_IDENTIFIER.test(row.column_name)) continue
      const colMeta: ColumnMeta = {
        columnName: row.column_name,
        camelName: toCamelCase(row.column_name),
        dataType: row.data_type,
        udtName: row.udt_name,
      }
      columns.push(colMeta)
      byColumn.set(colMeta.columnName, colMeta)
      byCamel.set(colMeta.camelName, colMeta)
    }
    const meta: TableMeta = { tableName: matched, columns, byColumn, byCamel }
    tableCache.set(model, meta)
    return meta
  }

  async function setRlsContext(q: Querier, identity: LiteModelBridgeIdentity, useAuthRole: boolean): Promise<string | null> {
    let previousRole: string | null = null
    if (useAuthRole) {
      const cur = await q<{ r: string }>('SELECT current_user::text AS r')
      previousRole = cur.rows[0]?.r ?? null
      await q(
        `SELECT set_config('role', 'authenticated', true),
                set_config('request.jwt.claims', $1, true),
                set_config('request.jwt.claim.role', 'authenticated', true),
                set_config('request.jwt.claim.sub', $2, true),
                set_config('request.jwt.claim.email', $3, true)`,
        [buildClaimsJson(identity), identity.actorId, identity.email ?? ''],
      )
    } else {
      await q(
        `SELECT set_config('request.jwt.claims', $1, true),
                set_config('request.jwt.claim.role', 'authenticated', true),
                set_config('request.jwt.claim.sub', $2, true),
                set_config('request.jwt.claim.email', $3, true)`,
        [buildClaimsJson(identity), identity.actorId, identity.email ?? ''],
      )
    }
    return previousRole
  }

  async function restoreRole(q: Querier, previousRole: string | null): Promise<void> {
    if (!previousRole) return
    await q(`SELECT set_config('role', $1, true)`, [previousRole])
  }

  function needsMetaRefresh(args: Record<string, unknown>, meta: TableMeta): boolean {
    const hasUnknownKey = (obj: unknown): boolean => {
      if (!isRecord(obj)) return false
      for (const [k, v] of Object.entries(obj)) {
        if (v === undefined) continue
        if (k === 'OR' && Array.isArray(v)) {
          if (v.some((entry) => hasUnknownKey(entry))) return true
          continue
        }
        if (!meta.byCamel.has(k) && !meta.byColumn.has(k)) {
          if (k.includes('_') && isRecord(v) && !hasUnknownKey(v)) continue
          return true
        }
      }
      return false
    }
    if (Array.isArray(args['data'])) {
      if (args['data'].some((item) => hasUnknownKey(item))) return true
    } else if (hasUnknownKey(args['data'])) {
      return true
    }
    if (hasUnknownKey(args['where'])) return true
    const orderByList = Array.isArray(args['orderBy']) ? args['orderBy'] : [args['orderBy']]
    return orderByList.some((item) => hasUnknownKey(item))
  }

  async function executeModelOp(
    q: Querier,
    identity: LiteModelBridgeIdentity,
    model: string,
    op: string,
    rawArgs: unknown,
  ): Promise<unknown> {
    const args = isRecord(rawArgs) ? rawArgs : {}
    let meta = await resolveTableMeta(q, model)
    if (needsMetaRefresh(args, meta)) {
      meta = await resolveTableMeta(q, model, true)
    }
    const tableSql = `"public".${quoteIdent(meta.tableName)}`
    const useAuthRole = await hasAuthenticatedRole(q)
    const prevRole = await setRlsContext(q, identity, useAuthRole)
    let result: unknown
    switch (op) {
      case 'findMany': {
        const params: unknown[] = []
        const whereSql = buildWhereSql(args['where'], meta, params)
        const orderSql = buildOrderBySql(args['orderBy'], meta)
        let limitSql = ''
        if (typeof args['take'] === 'number' && Number.isInteger(args['take']) && args['take'] >= 0) {
          params.push(args['take'])
          limitSql += ` LIMIT $${params.length}`
        }
        if (typeof args['skip'] === 'number' && Number.isInteger(args['skip']) && args['skip'] >= 0) {
          params.push(args['skip'])
          limitSql += ` OFFSET $${params.length}`
        }
        const res = await q<Record<string, unknown>>(`SELECT * FROM ${tableSql}${whereSql}${orderSql}${limitSql}`, params)
        result = res.rows.map((r) => rowToCamel(r, meta))
        break
      }
      case 'findFirst': {
        const params: unknown[] = []
        const whereSql = buildWhereSql(args['where'], meta, params)
        const orderSql = buildOrderBySql(args['orderBy'], meta)
        const res = await q<Record<string, unknown>>(`SELECT * FROM ${tableSql}${whereSql}${orderSql} LIMIT 1`, params)
        result = res.rows[0] ? rowToCamel(res.rows[0], meta) : null
        break
      }
      case 'findUniqueOrThrow': {
        const params: unknown[] = []
        const whereSql = buildWhereSql(args['where'], meta, params)
        const res = await q<Record<string, unknown>>(`SELECT * FROM ${tableSql}${whereSql} LIMIT 1`, params)
        if (!res.rows[0]) {
          throw new Error(`Record not found in ${meta.tableName}`)
        }
        result = rowToCamel(res.rows[0], meta)
        break
      }
      case 'createMany': {
        const rawData = Array.isArray(args['data']) ? args['data'] : isRecord(args['data']) ? [args['data']] : []
        if (rawData.length === 0) {
          result = { count: 0 }
          break
        }
        let totalCount = 0
        const skipDuplicates = args['skipDuplicates'] === true
        for (const entry of rawData) {
          if (!isRecord(entry)) throw new Error('Invalid createMany row payload')
          const cols: ColumnMeta[] = []
          const vals: unknown[] = []
          for (const [key, val] of Object.entries(entry)) {
            if (val === undefined) continue
            const col = meta.byCamel.get(key) ?? meta.byColumn.get(key)
            if (!col) throw new Error(`Unknown column in createMany: ${key}`)
            cols.push(col)
            vals.push(serializeParamValue(val, col))
          }
          if (cols.length === 0) throw new Error('createMany requires at least one column')
          const colList = cols.map((c) => quoteIdent(c.columnName)).join(', ')
          const placeholders = cols.map((c, idx) =>
            c.dataType === 'jsonb' || c.dataType === 'json' ? `$${idx + 1}::${c.dataType}` : `$${idx + 1}`,
          ).join(', ')
          const conflictSql = skipDuplicates ? ' ON CONFLICT DO NOTHING' : ''
          const res = await q(`INSERT INTO ${tableSql} (${colList}) VALUES (${placeholders})${conflictSql}`, vals)
          totalCount += res.affectedRows ?? 0
        }
        result = { count: totalCount }
        break
      }
      case 'updateMany': {
        const data = isRecord(args['data']) ? args['data'] : null
        if (!data) throw new Error('updateMany requires data object')
        const params: unknown[] = []
        const sets: string[] = []
        for (const [key, val] of Object.entries(data)) {
          if (val === undefined) continue
          const col = meta.byCamel.get(key) ?? meta.byColumn.get(key)
          if (!col) throw new Error(`Unknown column in updateMany: ${key}`)
          const quotedCol = quoteIdent(col.columnName)
          if (isRecord(val) && typeof val['increment'] === 'number' && Number.isFinite(val['increment'])) {
            params.push(val['increment'])
            sets.push(`${quotedCol} = ${quotedCol} + $${params.length}`)
          } else {
            params.push(serializeParamValue(val, col))
            const cast = col.dataType === 'jsonb' || col.dataType === 'json' ? `::${col.dataType}` : ''
            sets.push(`${quotedCol} = $${params.length}${cast}`)
          }
        }
        if (sets.length === 0) {
          result = { count: 0 }
          break
        }
        const whereSql = buildWhereSql(args['where'], meta, params)
        const res = await q(`UPDATE ${tableSql} SET ${sets.join(', ')}${whereSql}`, params)
        result = { count: res.affectedRows ?? 0 }
        break
      }
      case 'deleteMany': {
        const params: unknown[] = []
        const whereSql = buildWhereSql(args['where'], meta, params)
        const res = await q(`DELETE FROM ${tableSql}${whereSql}`, params)
        result = { count: res.affectedRows ?? 0 }
        break
      }
      default:
        throw new Error(`Unsupported model operation: ${op}`)
    }
    await restoreRole(q, prevRole)
    return result
  }

  async function executeLedgerOp(
    q: Querier,
    identity: LiteModelBridgeIdentity,
    op: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const command = typeof payload['command'] === 'string' ? payload['command'] : ''
    const operationId = typeof payload['operationId'] === 'string' ? payload['operationId'] : ''
    if (!command || !operationId) {
      throw new Error('Ledger operation requires command and operationId')
    }
    switch (op) {
      case 'lookupReceipt': {
        const res = await q<Record<string, unknown>>(
          `SELECT tenant_id AS "tenantId", actor_id AS "actorId", command,
                  operation_key AS "operationId", dispatch_key::text AS "dispatchKey",
                  status, audit_state AS audit, result::text AS result_json,
                  input_fingerprint AS "inputFingerprint", input_payload AS "inputPayload", kind
           FROM supacloud_commands.execution_receipts
           WHERE tenant_id = $1 AND actor_id = $2 AND command = $3 AND operation_key = $4`,
          [identity.tenantId, identity.actorId, command, operationId],
        )
        const row = res.rows[0]
        if (!row) return { found: false }
        const rawJson = row['result_json']
        const parsedResult = typeof rawJson === 'string' ? (JSON.parse(rawJson) as unknown) : undefined
        return {
          found: true,
          inputFingerprint: row['inputFingerprint'],
          inputPayload: row['inputPayload'] ?? null,
          kind: row['kind'] ?? 'transactional',
          receipt: {
            tenantId: row['tenantId'],
            actorId: row['actorId'],
            command: row['command'],
            operationId: row['operationId'],
            dispatchKey: row['dispatchKey'],
            status: row['status'],
            audit: row['audit'],
            ...(parsedResult !== undefined ? { result: parsedResult } : {}),
          },
        }
      }
      case 'insertReceipt': {
        const inputFingerprint = typeof payload['inputFingerprint'] === 'string' ? payload['inputFingerprint'] : ''
        if (!SAFE_SHA256_HEX.test(inputFingerprint)) {
          throw new Error('Valid 64-hex inputFingerprint is required')
        }
        const dispatchKey = typeof payload['dispatchKey'] === 'string' ? payload['dispatchKey'] : crypto.randomUUID()
        const inputPayload = typeof payload['inputPayload'] === 'string' ? payload['inputPayload'] : null
        const resultJson = JSON.stringify(payload['result'] ?? null)
        await q(
          `INSERT INTO supacloud_commands.execution_receipts
             (tenant_id, actor_id, command, operation_key, dispatch_key, kind, input_fingerprint, input_payload, status, audit_state, result)
           VALUES ($1, $2, $3, $4, $5::uuid, 'transactional', $6, $7, 'confirmed', 'complete', $8::text::jsonb)`,
          [identity.tenantId, identity.actorId, command, operationId, dispatchKey, inputFingerprint, inputPayload, resultJson],
        )
        return { ok: true, dispatchKey }
      }
      case 'insertAudit': {
        const event = typeof payload['event'] === 'string' && payload['event'] ? payload['event'] : `${command}.completed`
        const detailsJson = JSON.stringify(payload['details'] ?? {})
        await q(
          `INSERT INTO supacloud_commands.execution_audit
             (tenant_id, actor_id, command, operation_key, event, details)
           VALUES ($1, $2, $3, $4, $5, $6::text::jsonb)`,
          [identity.tenantId, identity.actorId, command, operationId, event, detailsJson],
        )
        return { ok: true }
      }
      default:
        throw new Error(`Unsupported ledger operation: ${op}`)
    }
  }

  function resetTxTimer(entry: ActiveTxEntry): void {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      if (!entry.settled) {
        entry.settled = true
        activeTxs.delete(entry.txId)
        entry.rejectTx(new Error(`Lite model transaction ${entry.txId} timed out after ${txIdleTimeoutMs}ms`))
      }
    }, txIdleTimeoutMs)
  }

  async function queueTxWork<T>(entry: ActiveTxEntry, fn: () => Promise<T>): Promise<T> {
    resetTxTimer(entry)
    let result!: T
    const next = entry.busy.then(async () => {
      result = await fn()
    })
    entry.busy = next.catch(() => {})
    await next
    return result
  }

  const handler = (async (request: Request): Promise<Response | null> => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname
    if (pathname !== MODEL_TX_PATH) return null
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method Not Allowed' }, 405)
    }
    if (options.runtimeMode === 'strict' || isNetworkExposed(host)) {
      return jsonResponse({ error: 'Lite model transaction bridge is disabled on strict or network-exposed hosts' }, 403)
    }
    if (!bearerMatches(request.headers.get('authorization'), token)) {
      return jsonResponse({ error: 'Unauthorized model bridge request' }, 401)
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!isRecord(body) || typeof body['action'] !== 'string') {
      return jsonResponse({ error: 'Expected JSON body with action' }, 400)
    }

    try {
      switch (body['action']) {
        case 'read': {
          const identity = parseIdentity(body['identity'])
          const model = typeof body['model'] === 'string' ? body['model'] : ''
          const op = typeof body['op'] === 'string' ? body['op'] : ''
          if (op !== 'findMany' && op !== 'findFirst') {
            return jsonResponse({ error: `Unsupported read op: ${op}` }, 400)
          }
          const result = await db.transaction((q) => executeModelOp(q, identity, model, op, body['args']))
          return jsonResponse(op === 'findMany' ? { rows: result } : { row: result })
        }

        case 'begin': {
          const identity = parseIdentity(body['identity'])
          await ensureLedgerInstalled()
          const txId = crypto.randomUUID()
          let startedResolve!: () => void
          let startedReject!: (err: unknown) => void
          const startedPromise = new Promise<void>((res, rej) => {
            startedResolve = res
            startedReject = rej
          })
          let resolveTx!: () => void
          let rejectTx!: (err: Error) => void
          const waitPromise = new Promise<void>((res, rej) => {
            resolveTx = res
            rejectTx = rej
          })
          const donePromise = db.transaction(async (q) => {
            const entry: ActiveTxEntry = {
              txId,
              identity,
              querier: q,
              roleToRestore: null,
              busy: Promise.resolve(),
              timer: null,
              resolveTx,
              rejectTx,
              donePromise: Promise.resolve(),
              settled: false,
            }
            resetTxTimer(entry)
            activeTxs.set(txId, entry)
            startedResolve()
            try {
              await waitPromise
            } finally {
              if (entry.timer) clearTimeout(entry.timer)
              activeTxs.delete(txId)
            }
          })
          // Ensure transaction entry is attached to entry.donePromise and unhandled rejections are captured.
          donePromise.catch((err) => {
            startedReject(err)
          })
          await startedPromise
          const entry = activeTxs.get(txId)
          if (entry) {
            entry.donePromise = donePromise
          }
          return jsonResponse({ txId })
        }

        case 'op': {
          const txId = typeof body['txId'] === 'string' ? body['txId'] : ''
          const entry = activeTxs.get(txId)
          if (!entry) {
            return jsonResponse({ error: `Unknown or expired transaction: ${txId}` }, 404)
          }
          const kind = body['kind']
          const result = await queueTxWork(entry, async () => {
            if (kind === 'model') {
              const model = typeof body['model'] === 'string' ? body['model'] : ''
              const op = typeof body['op'] === 'string' ? body['op'] : ''
              return executeModelOp(entry.querier, entry.identity, model, op, body['args'])
            }
            if (kind === 'ledger') {
              const op = typeof body['op'] === 'string' ? body['op'] : ''
              return executeLedgerOp(entry.querier, entry.identity, op, body)
            }
            throw new Error(`Unsupported op kind: ${String(kind)}`)
          })
          return jsonResponse({ result })
        }

        case 'commit': {
          const txId = typeof body['txId'] === 'string' ? body['txId'] : ''
          const entry = activeTxs.get(txId)
          if (!entry || entry.settled) {
            return jsonResponse({ error: `Unknown or already settled transaction: ${txId}` }, 404)
          }
          await entry.busy
          entry.settled = true
          if (entry.timer) clearTimeout(entry.timer)
          activeTxs.delete(txId)
          entry.resolveTx()
          await entry.donePromise
          return jsonResponse({ ok: true })
        }

        case 'rollback': {
          const txId = typeof body['txId'] === 'string' ? body['txId'] : ''
          const entry = activeTxs.get(txId)
          if (!entry || entry.settled) {
            return jsonResponse({ ok: true })
          }
          entry.settled = true
          if (entry.timer) clearTimeout(entry.timer)
          activeTxs.delete(txId)
          entry.rejectTx(new Error('Transaction rolled back by caller'))
          await entry.donePromise.catch(() => {})
          return jsonResponse({ ok: true })
        }

        default:
          return jsonResponse({ error: `Unknown model bridge action: ${body['action']}` }, 400)
      }
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400)
    }
  }) as LiteModelBridgeHandler

  handler.dispose = async () => {
    const entries = [...activeTxs.values()]
    activeTxs.clear()
    await Promise.all(entries.map(async (entry) => {
      if (!entry.settled) {
        entry.settled = true
        if (entry.timer) clearTimeout(entry.timer)
        entry.rejectTx(new Error('Model bridge disposed'))
        await entry.donePromise.catch(() => {})
      }
    }))
  }

  return handler
}
