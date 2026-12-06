import { describe, expect, test } from 'bun:test'
import { extractStaticSqlQueriesFromSource, verifySqlQueriesAgainstPostgres } from '../../compiler/src/sql-prepare-verify.js'
import { createBackend } from '../src/runtime/index.js'
import { createPgliteSqlPrepareExecutor } from '../src/sql-prepare-bridge.js'

describe('supacloud-lite SQLx-style PGlite PREPARE bridge', () => {
  test('validates SQL against real PGlite schema, returns PG paramTypes, rejects missing columns, and supports offline CI cache', async () => {
    const backend = await createBackend({ host: '127.0.0.1', log: () => {} })
    try {
      await backend.db.engine.exec(`
        CREATE TABLE public.widgets (
          id integer PRIMARY KEY,
          name text NOT NULL,
          active boolean NOT NULL DEFAULT true
        );
      `)

      const executor = createPgliteSqlPrepareExecutor({ db: backend.db })
      const validQueries = extractStaticSqlQueriesFromSource([
        {
          file: 'src/widgets.ts',
          content: `
            const q1 = await sql\`SELECT id, name FROM public.widgets WHERE id = \${id} AND name = \${name}\`;
            const q2 = await db.query("INSERT INTO public.widgets (id, name, active) VALUES ($1, $2, $3) RETURNING id", [1, 'a', true]);
          `,
        },
      ])

      const live = await verifySqlQueriesAgainstPostgres({
        queries: validQueries,
        executor,
        schemaHash: '1'.repeat(64),
      })
      expect(live.ok).toBe(true)
      expect(live.verifiedCount).toBe(2)

      const firstEntry = Object.values(live.cache.queries).find((e) => e.sql.startsWith('SELECT'))
      expect(firstEntry?.paramTypes).toEqual(['integer', 'text'])

      const insertEntry = Object.values(live.cache.queries).find((e) => e.sql.startsWith('INSERT'))
      expect(insertEntry?.paramTypes).toEqual(['integer', 'text', 'boolean'])

      // Broken column name is caught by real PostgreSQL PREPARE
      const badQueries = extractStaticSqlQueriesFromSource([
        {
          file: 'src/widgets-bad.ts',
          content: `const bad = await db.query("SELECT missing_col FROM public.widgets WHERE id = $1", [1]);`,
        },
      ])
      const badRes = await verifySqlQueriesAgainstPostgres({
        queries: badQueries,
        executor,
      })
      expect(badRes.ok).toBe(false)
      expect(badRes.diagnostics[0]?.errorCode).toBe('SC6009')
      expect(badRes.diagnostics[0]?.message).toContain('missing_col')

      // Offline CI verification works with no DB executor
      const offlineOk = await verifySqlQueriesAgainstPostgres({
        queries: validQueries,
        cache: live.cache,
        offline: true,
        schemaHash: '1'.repeat(64),
      })
      expect(offlineOk.ok).toBe(true)
      expect(offlineOk.verifiedCount).toBe(2)
    } finally {
      await backend.close()
    }
  })
})
