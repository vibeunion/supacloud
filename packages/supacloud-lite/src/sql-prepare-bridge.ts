import type { Database } from './runtime/db/database.js'

export interface LiteSqlPrepareColumnMeta {
  readonly name: string
  readonly typeOid?: number
}

export type LiteSqlPrepareResult =
  | {
      readonly ok: true
      readonly paramTypes: readonly string[]
      readonly columns: readonly LiteSqlPrepareColumnMeta[]
    }
  | {
      readonly ok: false
      readonly error: string
      readonly code?: string
    }

export interface LiteSqlPrepareExecutor {
  prepare(sql: string): Promise<LiteSqlPrepareResult>
}

const VALID_SINGLE_STATEMENT_CHECK = /^(?!\s*$)/

function stripSingleStatementSemicolon(sql: string): string {
  const trimmed = sql.trim()
  if (!VALID_SINGLE_STATEMENT_CHECK.test(trimmed)) {
    throw new Error('SQL statement must not be empty')
  }
  const withoutTrailing = trimmed.replace(/;+$/, '').trim()
  let inSingleQuote = false
  let inDoubleQuote = false
  for (let i = 0; i < withoutTrailing.length; i += 1) {
    const ch = withoutTrailing[i]!
    const prev = i > 0 ? withoutTrailing[i - 1] : ''
    if (ch === "'" && !inDoubleQuote && prev !== '\\') {
      inSingleQuote = !inSingleQuote
    } else if (ch === '"' && !inSingleQuote && prev !== '\\') {
      inDoubleQuote = !inDoubleQuote
    } else if (ch === ';' && !inSingleQuote && !inDoubleQuote) {
      throw new Error('Only a single SQL statement is permitted during PREPARE verification')
    }
  }
  return withoutTrailing
}

/**
 * Bridges `@supacloud/compiler`'s SQLx-style `PREPARE` verification onto a live
 * `SupaCloudLiteBackend['db']` (PGlite or native PG) instance without executing DML.
 */
export function createPgliteSqlPrepareExecutor(options: { readonly db: Database }): LiteSqlPrepareExecutor {
  let seq = 0

  return {
    async prepare(sql: string): Promise<LiteSqlPrepareResult> {
      seq += 1
      const stmtName = `supacloud_prepare_verify_${seq}`
      let cleanSql: string
      try {
        cleanSql = stripSingleStatementSemicolon(sql)
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }
      }

      try {
        await options.db.engine.exec(`PREPARE ${stmtName} AS ${cleanSql}`)
        const meta = await options.db.engine.query<{ param_types: string[] | null }>(
          'SELECT parameter_types::text[] AS param_types FROM pg_prepared_statements WHERE name = $1',
          [stmtName],
        )
        const paramTypes = Array.isArray(meta.rows[0]?.param_types) ? meta.rows[0].param_types : []
        return {
          ok: true,
          paramTypes,
          columns: [],
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const code =
          err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
            ? err.code
            : undefined
        return {
          ok: false,
          error: message,
          ...(code !== undefined ? { code } : {}),
        }
      } finally {
        await options.db.engine.exec(`DEALLOCATE ${stmtName}`).catch(() => {})
      }
    },
  }
}
