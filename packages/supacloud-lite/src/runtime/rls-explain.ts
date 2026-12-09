import type { Database } from './db/database.js'
import { quoteIdent } from './db/database.js'

const PG_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

function assertIdentifier(value: string, label: string): string {
  if (!PG_IDENTIFIER.test(value)) {
    throw new TypeError(`Invalid PostgreSQL ${label}: ${JSON.stringify(value)}`)
  }
  return value
}

export interface RlsPolicyDetail {
  name: string
  command: string
  permissive: boolean
  roles: string[]
  usingExpr: string | null
  withCheckExpr: string | null
}

export interface TableRlsInspection {
  schema: string
  table: string
  rlsEnabled: boolean
  rlsForced: boolean
  policies: RlsPolicyDetail[]
  grantsForRole: string[]
  missingGrant: boolean
}

export interface SchemaTableRlsSummary {
  schema: string
  table: string
  columns: Array<{
    name: string
    udtName: string
    isNullable: boolean
    hasDefault: boolean
    isPrimaryKey: boolean
  }>
  foreignKeys: Array<{
    constraintName: string
    srcColumns: string[]
    tgtSchema: string
    tgtTable: string
    tgtColumns: string[]
  }>
  rlsEnabled: boolean
  rlsForced: boolean
  policies: RlsPolicyDetail[]
  warnings: string[]
}

export interface SchemaRlsSummaryReport {
  schema: string
  tables: SchemaTableRlsSummary[]
  missingRlsTables: string[]
  warnings: string[]
}

export type RlsDiagnosticReason =
  | 'auth_rejected'
  | 'rls_denied_42501'
  | 'grant_missing'
  | 'rls_filtered_empty'
  | 'rls_zero_rows_affected'
  | 'rls_disabled_warning'

export type RlsOperationKind = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'RPC' | 'UNKNOWN'

export interface RlsDiagnostic {
  traceId: string
  timestamp: string
  method: string
  path: string
  status: number
  reason: RlsDiagnosticReason
  role: string
  jwtSub: string | null
  jwtClaims: Record<string, unknown> | null
  schema: string | null
  table: string | null
  operation: RlsOperationKind
  sqlState?: string
  errorMessage?: string
  tableRls: TableRlsInspection | null
  explanation: string
}

export type LocalRlsOperation = 'select' | 'insert' | 'update' | 'delete'
export type LocalRlsExpectedOutcome = 'allow' | 'deny' | 'empty'
export type LocalRlsActualOutcome = 'allowed' | 'denied' | 'filtered_empty'

export interface LocalRlsMatrixRole {
  readonly label: string
  readonly role: string
  readonly jwtClaims?: Record<string, unknown>
}

export interface LocalRlsMatrixProbe {
  readonly sql: string
  readonly params?: unknown[]
}

export interface LocalRlsMatrixTableSpec {
  readonly schema?: string
  readonly table: string
  readonly seedSql?: LocalRlsMatrixProbe
  readonly probes?: Partial<Record<LocalRlsOperation, LocalRlsMatrixProbe>>
  readonly expectations: Record<string, Partial<Record<LocalRlsOperation, LocalRlsExpectedOutcome>>>
}

export interface LocalRlsMatrixSpec {
  readonly roles: readonly LocalRlsMatrixRole[]
  readonly tables: readonly LocalRlsMatrixTableSpec[]
}

export interface LocalRlsMatrixCellResult {
  readonly schema: string
  readonly table: string
  readonly roleLabel: string
  readonly role: string
  readonly operation: LocalRlsOperation
  readonly expected: LocalRlsExpectedOutcome
  readonly actual: LocalRlsActualOutcome
  readonly passed: boolean
  readonly rowCount: number
  readonly error?: string
}

export interface LocalRlsMatrixReport {
  readonly passed: boolean
  readonly total: number
  readonly failedCount: number
  readonly results: readonly LocalRlsMatrixCellResult[]
}

const SAFE_CLAIM_KEYS = new Set([
  'sub',
  'role',
  'email',
  'aud',
  'iss',
  'exp',
  'iat',
  'aal',
  'amr',
  'app_metadata',
  'user_metadata',
])

export function sanitizeJwtClaims(claims: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null
  const out: Record<string, unknown> = {}
  for (const key of SAFE_CLAIM_KEYS) {
    if (key in claims && claims[key] !== undefined) {
      out[key] = claims[key]
    }
  }
  return out
}

function parsePgRoles(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string')
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      const inner = trimmed.slice(1, -1).trim()
      if (!inner) return []
      return inner.split(',').map((item) => item.replace(/^"|"$/g, '').trim()).filter(Boolean)
    }
    return trimmed ? [trimmed] : []
  }
  return []
}

async function queryPoliciesForSchema(
  db: Database,
  schema: string,
  table?: string
): Promise<Map<string, RlsPolicyDetail[]>> {
  const params: unknown[] = [schema]
  const tableClause = table ? ' AND tablename = $2' : ''
  if (table) params.push(table)

  const res = await db.query<{
    tablename: string
    policyname: string
    cmd: string
    permissive: string
    roles: unknown
    qual: string | null
    with_check: string | null
  }>(
    `SELECT tablename, policyname, cmd, permissive, roles, qual, with_check
     FROM pg_policies
     WHERE schemaname = $1${tableClause}
     ORDER BY tablename, policyname`,
    params
  )

  const byTable = new Map<string, RlsPolicyDetail[]>()
  for (const row of res.rows) {
    const list = byTable.get(row.tablename) ?? []
    list.push({
      name: row.policyname,
      command: row.cmd,
      permissive: String(row.permissive).toUpperCase() !== 'RESTRICTIVE',
      roles: parsePgRoles(row.roles),
      usingExpr: row.qual ?? null,
      withCheckExpr: row.with_check ?? null,
    })
    byTable.set(row.tablename, list)
  }
  return byTable
}

async function queryTableRlsFlags(
  db: Database,
  schema: string,
  table?: string
): Promise<Map<string, { rlsEnabled: boolean; rlsForced: boolean }>> {
  const params: unknown[] = [schema]
  const tableClause = table ? ' AND c.relname = $2' : ''
  if (table) params.push(table)

  const res = await db.query<{
    relname: string
    relrowsecurity: boolean
    relforcerowsecurity: boolean
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')${tableClause}
     ORDER BY c.relname`,
    params
  )

  const flags = new Map<string, { rlsEnabled: boolean; rlsForced: boolean }>()
  for (const row of res.rows) {
    flags.set(row.relname, {
      rlsEnabled: Boolean(row.relrowsecurity),
      rlsForced: Boolean(row.relforcerowsecurity),
    })
  }
  return flags
}

async function queryRoleTableGrants(
  db: Database,
  schema: string,
  table: string,
  role: string
): Promise<string[]> {
  if (!PG_IDENTIFIER.test(role) || !PG_IDENTIFIER.test(schema) || !PG_IDENTIFIER.test(table)) {
    return []
  }
  const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`
  try {
    const res = await db.query<{
      can_select: boolean
      can_insert: boolean
      can_update: boolean
      can_delete: boolean
    }>(
      `SELECT has_table_privilege($1, $2, 'SELECT') AS can_select,
              has_table_privilege($1, $2, 'INSERT') AS can_insert,
              has_table_privilege($1, $2, 'UPDATE') AS can_update,
              has_table_privilege($1, $2, 'DELETE') AS can_delete`,
      [role, qualified]
    )
    const row = res.rows[0]
    if (!row) return []
    const grants: string[] = []
    if (row.can_select) grants.push('SELECT')
    if (row.can_insert) grants.push('INSERT')
    if (row.can_update) grants.push('UPDATE')
    if (row.can_delete) grants.push('DELETE')
    return grants
  } catch {
    return []
  }
}

export async function inspectTableRls(
  db: Database,
  schema: string,
  table: string,
  role: string,
  operation: RlsOperationKind
): Promise<TableRlsInspection | null> {
  if (!PG_IDENTIFIER.test(schema) || !PG_IDENTIFIER.test(table)) return null
  const flagsMap = await queryTableRlsFlags(db, schema, table)
  const flags = flagsMap.get(table)
  if (!flags) return null

  const policiesMap = await queryPoliciesForSchema(db, schema, table)
  const policies = policiesMap.get(table) ?? []
  const grantsForRole = await queryRoleTableGrants(db, schema, table, role)
  const privilegeNeeded =
    operation === 'SELECT' || operation === 'INSERT' || operation === 'UPDATE' || operation === 'DELETE'
      ? operation
      : null
  const missingGrant =
    role !== 'service_role' && privilegeNeeded !== null && !grantsForRole.includes(privilegeNeeded)

  return {
    schema,
    table,
    rlsEnabled: flags.rlsEnabled,
    rlsForced: flags.rlsForced,
    policies,
    grantsForRole,
    missingGrant,
  }
}

export async function inspectSchemaRlsSummary(
  db: Database,
  schema = 'public'
): Promise<SchemaRlsSummaryReport> {
  assertIdentifier(schema, 'schema')
  const info = await db.getSchemaInfo(schema)
  const flagsMap = await queryTableRlsFlags(db, schema)
  const policiesMap = await queryPoliciesForSchema(db, schema)

  const tables: SchemaTableRlsSummary[] = []
  const missingRlsTables: string[] = []
  const warnings: string[] = []

  const sortedNames = [...info.tables.keys()].sort()
  for (const tableName of sortedNames) {
    if (schema === 'public' && tableName === 'supacloud_pgredis_kv') continue
    const tableInfo = info.tables.get(tableName)
    if (!tableInfo) continue
    const flags = flagsMap.get(tableName) ?? { rlsEnabled: false, rlsForced: false }
    const policies = policiesMap.get(tableName) ?? []
    const tableWarnings: string[] = []

    if (!flags.rlsEnabled) {
      const fqName = `${schema}.${tableName}`
      missingRlsTables.push(fqName)
      const msg = `RLS is disabled on ${fqName}. Enable row-level security with: ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(tableName)} ENABLE ROW LEVEL SECURITY;`
      tableWarnings.push(msg)
      warnings.push(msg)
    } else if (policies.length === 0) {
      const msg = `RLS is enabled on ${schema}.${tableName} with 0 policies (all non-service_role queries will return empty or 42501).`
      tableWarnings.push(msg)
      warnings.push(msg)
    }

    const fks = info.foreignKeys
      .filter((fk) => fk.srcSchema === schema && fk.srcTable === tableName)
      .map((fk) => ({
        constraintName: fk.constraintName,
        srcColumns: fk.srcColumns,
        tgtSchema: fk.tgtSchema,
        tgtTable: fk.tgtTable,
        tgtColumns: fk.tgtColumns,
      }))

    tables.push({
      schema,
      table: tableName,
      columns: tableInfo.columns.map((c) => ({
        name: c.name,
        udtName: c.udtName,
        isNullable: c.isNullable,
        hasDefault: c.hasDefault,
        isPrimaryKey: c.isPrimaryKey,
      })),
      foreignKeys: fks,
      rlsEnabled: flags.rlsEnabled,
      rlsForced: flags.rlsForced,
      policies,
      warnings: tableWarnings,
    })
  }

  return { schema, tables, missingRlsTables, warnings }
}

export function buildRlsExplanation(input: {
  reason: RlsDiagnosticReason
  role: string
  jwtSub: string | null
  schema: string | null
  table: string | null
  operation: RlsOperationKind
  status: number
  sqlState?: string
  errorMessage?: string
  tableRls: TableRlsInspection | null
}): string {
  const actor = input.jwtSub ? `role=${input.role} (sub=${input.jwtSub})` : `role=${input.role} (unauthenticated/no sub)`
  const target = input.schema && input.table ? `${input.schema}.${input.table}` : 'request target'

  if (input.reason === 'auth_rejected') {
    return `Authentication rejected (HTTP ${input.status}) for ${actor}${input.errorMessage ? `: ${input.errorMessage}` : ''}. Verify apikey and Authorization Bearer JWT headers.`
  }

  if (!input.tableRls) {
    return `${input.operation} on ${target} failed with HTTP ${input.status} for ${actor}${input.errorMessage ? `: ${input.errorMessage}` : ''}.`
  }

  const parts: string[] = []
  if (input.tableRls.missingGrant) {
    parts.push(
      `Missing table privilege: role "${input.role}" lacks ${input.operation} GRANT on ${target} (current grants: ${input.tableRls.grantsForRole.join(', ') || 'none'}).`
    )
  }

  if (!input.tableRls.rlsEnabled) {
    parts.push(`rls_enabled=false on ${target}.`)
  } else if (input.tableRls.policies.length === 0) {
    parts.push(
      `rls_enabled=true on ${target}, but 0 pg_policies are defined — PostgreSQL denies all ${input.operation} access for ${actor} by default.`
    )
  } else {
    const matching = input.tableRls.policies.filter(
      (p) => (p.command === 'ALL' || p.command === input.operation) && (p.roles.includes('public') || p.roles.includes(input.role))
    )
    const relevant = matching.length > 0 ? matching : input.tableRls.policies
    const policySummaries = relevant.map((p) => {
      const clauses: string[] = []
      if (p.usingExpr) clauses.push(`USING (${p.usingExpr})`)
      if (p.withCheckExpr) clauses.push(`WITH CHECK (${p.withCheckExpr})`)
      return `${p.name} [${p.command}, roles=${p.roles.join(',') || 'public'}]: ${clauses.join(' ') || '(no expression)'}`
    })
    if (input.reason === 'rls_filtered_empty') {
      parts.push(
        `SELECT on ${target} returned [] for ${actor}. Either no matching rows exist or RLS USING predicate filtered them out. Active policies: ${policySummaries.join('; ')}.`
      )
    } else if (input.reason === 'rls_zero_rows_affected') {
      parts.push(
        `${input.operation} on ${target} affected 0 rows for ${actor}. Existing rows may be hidden by RLS USING policy. Active policies: ${policySummaries.join('; ')}.`
      )
    } else {
      parts.push(
        `${input.operation} on ${target} denied (HTTP ${input.status}${input.sqlState ? `, SQLSTATE ${input.sqlState}` : ''}) for ${actor}. Active policies: ${policySummaries.join('; ')}.`
      )
    }
  }

  if (input.errorMessage && !parts.some((p) => p.includes(input.errorMessage!))) {
    parts.push(`DB error: ${input.errorMessage}`)
  }

  return parts.join(' ')
}

export class RlsDiagnosticBuffer {
  private readonly items: RlsDiagnostic[] = []

  constructor(private readonly maxEntries = 200) {}

  push(entry: RlsDiagnostic): void {
    if (this.items.length >= this.maxEntries) {
      this.items.shift()
    }
    this.items.push(entry)
  }

  list(filter: { traceId?: string; limit?: number } = {}): RlsDiagnostic[] {
    const filtered = filter.traceId
      ? this.items.filter((item) => item.traceId === filter.traceId)
      : this.items
    const limit = filter.limit && filter.limit > 0 ? filter.limit : 50
    return filtered.slice(-limit).reverse()
  }

  clear(): void {
    this.items.length = 0
  }

  get size(): number {
    return this.items.length
  }
}

class RlsMatrixRollback extends Error {
  constructor(
    public readonly outcome: {
      actual: LocalRlsActualOutcome
      rowCount: number
      error?: string
    }
  ) {
    super('rls matrix rollback')
  }
}

const ALL_LOCAL_OPS: readonly LocalRlsOperation[] = ['select', 'insert', 'update', 'delete']

function matchesExpected(expected: LocalRlsExpectedOutcome, actual: LocalRlsActualOutcome): boolean {
  if (expected === 'allow') return actual === 'allowed'
  if (expected === 'empty') return actual === 'filtered_empty'
  return actual === 'denied' || actual === 'filtered_empty'
}

export async function runLocalRlsMatrix(
  db: Database,
  spec?: LocalRlsMatrixSpec,
  options: { schema?: string } = {}
): Promise<LocalRlsMatrixReport> {
  const targetSchema = options.schema ?? 'public'
  assertIdentifier(targetSchema, 'schema')

  let resolvedSpec: LocalRlsMatrixSpec
  if (spec) {
    resolvedSpec = spec
  } else {
    const summary = await inspectSchemaRlsSummary(db, targetSchema)
    const defaultRoles: LocalRlsMatrixRole[] = [
      { label: 'anon', role: 'anon', jwtClaims: { role: 'anon' } },
      {
        label: 'user_a',
        role: 'authenticated',
        jwtClaims: {
          role: 'authenticated',
          sub: '00000000-0000-4000-8000-00000000000a',
          email: 'user_a@local.test',
        },
      },
      {
        label: 'user_b',
        role: 'authenticated',
        jwtClaims: {
          role: 'authenticated',
          sub: '00000000-0000-4000-8000-00000000000b',
          email: 'user_b@local.test',
        },
      },
    ]
    const tables: LocalRlsMatrixTableSpec[] = summary.tables.map((t) => ({
      schema: t.schema,
      table: t.table,
      probes: {
        select: { sql: `SELECT * FROM ${quoteIdent(t.schema)}.${quoteIdent(t.table)} LIMIT 5` },
      },
      expectations: {
        anon: { select: t.rlsEnabled ? 'deny' : 'allow' },
        user_a: { select: 'empty' },
        user_b: { select: 'empty' },
      },
    }))
    resolvedSpec = { roles: defaultRoles, tables }
  }

  const results: LocalRlsMatrixCellResult[] = []

  for (const tableSpec of resolvedSpec.tables) {
    const schema = tableSpec.schema ?? targetSchema
    assertIdentifier(schema, 'schema')
    assertIdentifier(tableSpec.table, 'table')

    for (const roleCtx of resolvedSpec.roles) {
      assertIdentifier(roleCtx.role, 'role')
      const expectations = tableSpec.expectations[roleCtx.label] ?? {}

      for (const operation of ALL_LOCAL_OPS) {
        const expected = expectations[operation]
        if (!expected) continue

        const probe =
          tableSpec.probes?.[operation] ??
          (operation === 'select'
            ? { sql: `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(tableSpec.table)} LIMIT 5` }
            : undefined)

        if (!probe) {
          throw new Error(
            `runLocalRlsMatrix: missing probe statement for ${schema}.${tableSpec.table} (${operation})`
          )
        }

        let outcome: { actual: LocalRlsActualOutcome; rowCount: number; error?: string } = {
          actual: 'denied',
          rowCount: 0,
        }

        try {
          await db.engine.transaction(async (tx) => {
            if (tableSpec.seedSql) {
              await tx.query(tableSpec.seedSql.sql, tableSpec.seedSql.params)
            }
            const sub = typeof roleCtx.jwtClaims?.['sub'] === 'string' ? roleCtx.jwtClaims['sub'] : ''
            const email = typeof roleCtx.jwtClaims?.['email'] === 'string' ? roleCtx.jwtClaims['email'] : ''
            const roleClaim =
              typeof roleCtx.jwtClaims?.['role'] === 'string' && roleCtx.jwtClaims['role']
                ? roleCtx.jwtClaims['role']
                : roleCtx.role
            await tx.query(
              `SELECT set_config('role', $1, true),
                      set_config('request.jwt.claims', $2, true),
                      set_config('request.jwt.claim.role', $3, true),
                      set_config('request.jwt.claim.sub', $4, true),
                      set_config('request.jwt.claim.email', $5, true)`,
              [
                roleCtx.role,
                roleCtx.jwtClaims ? JSON.stringify(roleCtx.jwtClaims) : '',
                roleClaim,
                sub,
                email,
              ]
            )
            let cellOutcome: { actual: LocalRlsActualOutcome; rowCount: number; error?: string }
            try {
              const res = await tx.query(probe.sql, probe.params)
              const rowCount =
                Array.isArray(res.rows) && res.rows.length > 0
                  ? res.rows.length
                  : typeof res.affectedRows === 'number'
                    ? res.affectedRows
                    : 0
              cellOutcome = {
                actual: rowCount > 0 ? 'allowed' : 'filtered_empty',
                rowCount,
              }
            } catch (err) {
              cellOutcome = {
                actual: 'denied',
                rowCount: 0,
                error: err instanceof Error ? err.message : String(err),
              }
            }
            throw new RlsMatrixRollback(cellOutcome)
          })
        } catch (err) {
          if (err instanceof RlsMatrixRollback) {
            outcome = err.outcome
          } else {
            outcome = {
              actual: 'denied',
              rowCount: 0,
              error: err instanceof Error ? err.message : String(err),
            }
          }
        }

        results.push({
          schema,
          table: tableSpec.table,
          roleLabel: roleCtx.label,
          role: roleCtx.role,
          operation,
          expected,
          actual: outcome.actual,
          passed: matchesExpected(expected, outcome.actual),
          rowCount: outcome.rowCount,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        })
      }
    }
  }

  const failedCount = results.filter((r) => !r.passed).length
  return {
    passed: failedCount === 0,
    total: results.length,
    failedCount,
    results,
  }
}
