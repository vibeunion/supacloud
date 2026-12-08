import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackend } from '../src/runtime/index.js'
import { runZModelCatalogSync, startDevWatchLoop } from '../src/dev-watch.js'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('supacloud-lite dev watch & trace waterfall', () => {
  test('captures W3C traceparent spans and serves JSON + HTML Trace Waterfall on loopback', async () => {
    const backend = await createBackend({ memory: true, host: '127.0.0.1', log: () => {} })
    try {
      await backend.db.exec('CREATE TABLE public.items (id integer primary key, title text not null);')
      const res = await backend.fetch('http://127.0.0.1/rest/v1/items', {
        headers: {
          apikey: backend.anonKey,
          authorization: `Bearer ${backend.anonKey}`,
        },
      })
      expect(res.status).toBe(200)
      const traceId = res.headers.get('x-supacloud-trace-id')
      expect(traceId).toMatch(/^[0-9a-f]{32}$/)
      expect(res.headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)

      const traceRes = await backend.fetch(`http://127.0.0.1/_supacloud/traces?trace_id=${traceId}`)
      expect(traceRes.status).toBe(200)
      const traceJson = (await traceRes.json()) as { traces: Array<{ layer: string; name: string }> }
      expect(traceJson.traces.map((t) => t.layer).sort()).toEqual(['http', 'rest'])

      const uiRes = await backend.fetch('http://127.0.0.1/_supacloud/traces/ui')
      expect(uiRes.status).toBe(200)
      expect(uiRes.headers.get('content-type')).toContain('text/html')
      const html = await uiRes.text()
      expect(html).toContain('SupaCloud Lite · Trace Waterfall')

      const clearRes = await backend.fetch('http://127.0.0.1/_supacloud/traces', { method: 'DELETE' })
      expect(clearRes.status).toBe(200)
      expect(backend.traces.size).toBe(0)
    } finally {
      await backend.close()
    }
  })

  test('disables trace debug endpoints when host is network-exposed', async () => {
    const backend = await createBackend({
      memory: true,
      host: '0.0.0.0',
      jwtSecret: 'a-strong-32-character-secret-for-test-only-01',
      log: () => {},
    })
    try {
      const uiRes = await backend.fetch('http://127.0.0.1/_supacloud/traces/ui')
      expect(uiRes.status).toBe(401)
    } finally {
      await backend.close()
    }
  })

  test('runZModelCatalogSync and startDevWatchLoop emit catalog, rest-types, graphql SDL, and grants', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supacloud-lite-dev-'))
    tempDirs.push(root)
    mkdirSync(join(root, 'zenstack'), { recursive: true })
    const schemaPath = join(root, 'zenstack', 'schema.zmodel')
    writeFileSync(
      schemaPath,
      `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

model Todo {
  id String @id @default(cuid())
  title String
  @@allow("read", true)
}
`,
    )

    const initial = await runZModelCatalogSync({ projectDir: root, log: () => {} })
    expect(initial.synced).toBe(true)
    expect(initial.modelCount).toBe(1)
    expect(existsSync(join(root, '.supacloud-lite', 'generated', 'data-catalog.json'))).toBe(true)
    expect(existsSync(join(root, '.supacloud-lite', 'generated', 'rest-types.ts'))).toBe(true)
    expect(existsSync(join(root, '.supacloud-lite', 'generated', 'catalog.graphql'))).toBe(true)
    expect(existsSync(join(root, '.supacloud-lite', 'generated', 'grants.sql'))).toBe(true)
    const modelsSchemaPath = join(root, '.supacloud-lite', 'generated', 'models.schema.ts')
    const txPath = join(root, '.supacloud-lite', 'generated', 'tx.ts')
    expect(existsSync(modelsSchemaPath)).toBe(true)
    expect(existsSync(txPath)).toBe(true)
    const modelsSchemaText = readFileSync(modelsSchemaPath, 'utf8')
    const txText = readFileSync(txPath, 'utf8')
    expect(modelsSchemaText).toContain('export const TodoSchema = Type.Object(')
    expect(txText).toContain('export interface GeneratedCommandTx')
    expect(modelsSchemaText).not.toMatch(/\bany\b/)
    expect(txText).not.toMatch(/\bany\b/)

    // When the app workspace has generated/models.schema.ts, runZModelCatalogSync mirrors updates there too.
    mkdirSync(join(root, 'generated'), { recursive: true })
    writeFileSync(join(root, 'generated', 'models.schema.ts'), '// stale\n')
    await runZModelCatalogSync({ projectDir: root, log: () => {} })
    expect(readFileSync(join(root, 'generated', 'models.schema.ts'), 'utf8')).toContain('export const TodoSchema')
    expect(readFileSync(join(root, 'generated', 'tx.ts'), 'utf8')).toContain('export interface GeneratedCommandTx')

    const watcher = startDevWatchLoop({ projectDir: root, debounceMs: 50, log: () => {} })
    watcher.close()
  })
})
