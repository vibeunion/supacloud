import { describe, expect, test } from 'bun:test'
import { createBackend } from '../src/runtime/index.js'

describe('supacloud-lite local Studio dashboard', () => {
  test('serves loopback-only Studio HTML, overview without service_role leak, SQL runner, and command ledger', async () => {
    const backend = await createBackend({
      host: '127.0.0.1',
      log: () => {},
      functions: {
        hello: async () => Response.json({ ok: true }),
      },
    })
    try {
      const htmlRes = await backend.fetch('http://127.0.0.1/_supacloud/studio')
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.headers.get('content-type')).toContain('text/html')
      const html = await htmlRes.text()
      expect(html).toContain('SupaCloud Lite · Local Studio')
      expect(html).toContain('Overview &amp; Auth')
      expect(html).toContain('Tables &amp; SQL Runner')
      expect(html).toContain('Trace Waterfall')
      expect(html).toContain('Command Receipts Ledger')

      const overviewRes = await backend.fetch('http://127.0.0.1/_supacloud/studio/api/overview')
      expect(overviewRes.status).toBe(200)
      const overviewRaw = await overviewRes.text()
      expect(overviewRaw).not.toContain(backend.serviceRoleKey)
      expect(overviewRaw).not.toContain(backend.jwtSecret)
      const overview = JSON.parse(overviewRaw) as {
        status: string
        host: string
        anon_key_preview: string
        functions: string[]
      }
      expect(overview.status).toBe('healthy')
      expect(overview.host).toBe('127.0.0.1')
      expect(overview.functions).toEqual(['hello'])
      expect(overview.anon_key_preview.length).toBeGreaterThan(8)

      const createRes = await backend.fetch('http://127.0.0.1/_supacloud/studio/api/sql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sql: 'CREATE TABLE public.studio_notes (id integer primary key, title text not null);',
        }),
      })
      expect(createRes.status).toBe(200)

      const insertRes = await backend.fetch('http://127.0.0.1/_supacloud/studio/api/sql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sql: `INSERT INTO public.studio_notes (id, title) VALUES (1, 'hello studio') RETURNING *;`,
        }),
      })
      expect(insertRes.status).toBe(200)
      const insertJson = (await insertRes.json()) as {
        rows: Array<{ id: number; title: string }>
        rowCount: number
      }
      expect(insertJson.rowCount).toBe(1)
      expect(insertJson.rows[0]).toEqual({ id: 1, title: 'hello studio' })

      const tablesRes = await backend.fetch('http://127.0.0.1/_supacloud/studio/api/tables')
      expect(tablesRes.status).toBe(200)
      const tablesJson = (await tablesRes.json()) as { tables: Array<{ table: string; rows: number }> }
      expect(tablesJson.tables.some((t) => t.table === 'studio_notes' && t.rows === 1)).toBe(true)

      const emptyLedgerRes = await backend.fetch('http://127.0.0.1/_supacloud/studio/api/command-ledger')
      expect(emptyLedgerRes.status).toBe(200)
      const emptyLedger = (await emptyLedgerRes.json()) as { installed: boolean; items: unknown[] }
      expect(emptyLedger.installed).toBe(false)
      expect(emptyLedger.items).toEqual([])

      await backend.db.exec(`
        CREATE SCHEMA IF NOT EXISTS supacloud_commands;
        CREATE TABLE supacloud_commands.execution_receipts (
          tenant_id text not null,
          actor_id text not null,
          command text not null,
          operation_key text not null,
          kind text not null,
          status text not null,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now()
        );
        CREATE TABLE supacloud_commands.execution_audit (
          tenant_id text not null,
          command text not null,
          operation_key text not null,
          event text not null,
          created_at timestamptz not null default now()
        );
        INSERT INTO supacloud_commands.execution_receipts (tenant_id, actor_id, command, operation_key, kind, status)
        VALUES ('t-1', 'user-1', 'orders.create', 'op-100', 'transactional', 'confirmed');
        INSERT INTO supacloud_commands.execution_audit (tenant_id, command, operation_key, event)
        VALUES ('t-1', 'orders.create', 'op-100', 'command.confirmed');
      `)

      const ledgerRes = await backend.fetch('http://127.0.0.1/_supacloud/studio/api/command-ledger')
      expect(ledgerRes.status).toBe(200)
      const ledger = (await ledgerRes.json()) as {
        installed: boolean
        summary: { total: number; confirmed: number; rejected: number; pending: number }
        items: Array<{ command: string; status: string; audit_event: string }>
      }
      expect(ledger.installed).toBe(true)
      expect(ledger.summary.total).toBe(1)
      expect(ledger.summary.confirmed).toBe(1)
      expect(ledger.items[0]?.command).toBe('orders.create')
      expect(ledger.items[0]?.audit_event).toBe('command.confirmed')
    } finally {
      await backend.close()
    }
  })

  test('blocks Studio HTML and API with 403 when listening on a network-exposed host', async () => {
    const backend = await createBackend({
      host: '0.0.0.0',
      jwtSecret: 'a-strong-32-character-secret-for-test-only-02',
      log: () => {},
    })
    try {
      const uiRes = await backend.fetch('http://127.0.0.1/_supacloud/studio')
      expect(uiRes.status).toBe(403)
      const apiRes = await backend.fetch('http://127.0.0.1/_supacloud/studio/api/overview')
      expect(apiRes.status).toBe(403)
    } finally {
      await backend.close()
    }
  })
})
