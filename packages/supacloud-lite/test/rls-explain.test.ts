import { describe, expect, test } from 'bun:test'
import { AppHostOrchestrator } from '../src/apphost.js'
import { createBackend, signJwt } from '../src/runtime/index.js'

describe('supacloud-lite RLS explainability & local debug endpoints', () => {
  test('captures 42501 / missing GRANT diagnostics with role, sub, policies, and explanation', async () => {
    const backend = await createBackend({ memory: true, host: '127.0.0.1', log: () => {} })
    try {
      await backend.db.exec(`
        CREATE TABLE public.secrets_box (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          owner_id uuid NOT NULL,
          note text NOT NULL
        );
        ALTER TABLE public.secrets_box ENABLE ROW LEVEL SECURITY;
        REVOKE ALL ON public.secrets_box FROM anon, authenticated;
        GRANT SELECT ON public.secrets_box TO authenticated;
        CREATE POLICY "owner_select" ON public.secrets_box
          FOR SELECT TO authenticated
          USING ((auth.uid() = owner_id));
      `)

      // anon lacks SELECT grant -> 401/403 with grant_missing diagnostic
      const anonRes = await backend.fetch('http://127.0.0.1/rest/v1/secrets_box', {
        headers: {
          apikey: backend.anonKey,
          authorization: `Bearer ${backend.anonKey}`,
        },
      })
      expect([401, 403]).toContain(anonRes.status)
      const anonTraceId = anonRes.headers.get('x-supacloud-trace-id')
      expect(anonTraceId).toBeTruthy()

      const rlsRes = await backend.fetch(`http://127.0.0.1/_supacloud/debug/rls?trace_id=${anonTraceId}`)
      expect(rlsRes.status).toBe(200)
      const rlsJson = (await rlsRes.json()) as {
        diagnostics: Array<{
          reason: string
          role: string
          tableRls: { missingGrant: boolean; rlsEnabled: boolean; policies: Array<{ name: string }> } | null
          explanation: string
        }>
      }
      expect(rlsJson.diagnostics.length).toBe(1)
      expect(rlsJson.diagnostics[0]!.reason).toBe('grant_missing')
      expect(rlsJson.diagnostics[0]!.role).toBe('anon')
      expect(rlsJson.diagnostics[0]!.tableRls?.missingGrant).toBe(true)
      expect(rlsJson.diagnostics[0]!.tableRls?.rlsEnabled).toBe(true)
      expect(rlsJson.diagnostics[0]!.explanation).toContain('Missing table privilege')

      // authenticated user inserts without INSERT grant -> 403 with policy & grant details
      const userToken = await signJwt(
        {
          role: 'authenticated',
          aud: 'authenticated',
          sub: '11111111-1111-4111-8111-111111111111',
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        backend.jwtSecret
      )
      const insertRes = await backend.fetch('http://127.0.0.1/rest/v1/secrets_box', {
        method: 'POST',
        headers: {
          apikey: backend.anonKey,
          authorization: `Bearer ${userToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ owner_id: '11111111-1111-4111-8111-111111111111', note: 'hi' }),
      })
      expect(insertRes.status).toBe(403)
      const insertTraceId = insertRes.headers.get('x-supacloud-trace-id')!
      const traceRes = await backend.fetch(`http://127.0.0.1/_supacloud/traces?trace_id=${insertTraceId}`)
      const traceJson = (await traceRes.json()) as {
        traces: Array<{ layer: string; rlsDiagnostic?: { jwtSub: string | null; reason: string } }>
      }
      const restSpan = traceJson.traces.find((s) => s.layer === 'rest')
      expect(restSpan?.rlsDiagnostic?.jwtSub).toBe('11111111-1111-4111-8111-111111111111')
      expect(restSpan?.rlsDiagnostic?.reason).toBe('grant_missing')
    } finally {
      await backend.close()
    }
  })

  test('captures silent empty [] on GET with RLS enabled and explains active USING policies', async () => {
    const backend = await createBackend({ memory: true, host: '127.0.0.1', log: () => {} })
    try {
      const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      await backend.db.exec(`
        CREATE TABLE public.notes (
          id serial PRIMARY KEY,
          user_id uuid NOT NULL,
          title text NOT NULL
        );
        INSERT INTO public.notes (user_id, title) VALUES ('${ownerId}', 'Owner Secret');
        ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
        GRANT SELECT ON public.notes TO authenticated;
        CREATE POLICY "notes_owner_only" ON public.notes
          FOR SELECT TO authenticated
          USING ((auth.uid() = user_id));
      `)

      const testRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/test-as-user', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'GET',
          path: '/rest/v1/notes',
          role: 'authenticated',
          userId: otherId,
        }),
      })
      expect(testRes.status).toBe(200)
      const payload = (await testRes.json()) as {
        status: number
        body: unknown[]
        role: string
        userId: string
        rlsDiagnostic: {
          reason: string
          jwtSub: string | null
          tableRls: { policies: Array<{ name: string; usingExpr: string | null }> } | null
          explanation: string
        } | null
      }
      expect(payload.status).toBe(200)
      expect(payload.body).toEqual([])
      expect(payload.rlsDiagnostic?.reason).toBe('rls_filtered_empty')
      expect(payload.rlsDiagnostic?.jwtSub).toBe(otherId)
      expect(payload.rlsDiagnostic?.tableRls?.policies[0]?.name).toBe('notes_owner_only')
      expect(payload.rlsDiagnostic?.explanation).toContain('notes_owner_only')
      expect(payload.rlsDiagnostic?.explanation).toContain('USING')

      // Rejects service_role in test-as-user
      const forbiddenRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/test-as-user', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: '/rest/v1/notes', role: 'service_role' }),
      })
      expect(forbiddenRes.status).toBe(400)
    } finally {
      await backend.close()
    }
  })

  test('supports debug/schema, debug/apply-migrations, debug/rls-matrix, and debug/errors with AppHost', async () => {
    const backend = await createBackend({ memory: true, host: '127.0.0.1', log: () => {} })
    const appHost = new AppHostOrchestrator({
      manifest: {
        services: [
          {
            name: 'failing-ui',
            command: process.execPath,
            args: ['-e', 'console.error("vite boot error"); process.exit(1)'],
          },
        ],
      },
      projectDir: process.cwd(),
      apiUrl: 'http://127.0.0.1:54321',
      anonKey: backend.anonKey,
    })
    backend.setAppHost(appHost)
    appHost.startAll()

    try {
      // Wait briefly for child process to emit stderr and exit
      await new Promise((r) => setTimeout(r, 250))

      const applyRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/apply-migrations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          migrations: [
            {
              name: '20260101000000_projects',
              sql: `
                CREATE TABLE public.projects (
                  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                  owner_id uuid NOT NULL,
                  name text NOT NULL
                );
                CREATE TABLE public.unprotected_logs (
                  id serial PRIMARY KEY,
                  msg text NOT NULL
                );
                ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
                REVOKE ALL ON public.projects FROM anon, authenticated;
                GRANT SELECT, INSERT ON public.projects TO authenticated;
                CREATE POLICY "projects_owner" ON public.projects
                  FOR ALL TO authenticated
                  USING ((auth.uid() = owner_id))
                  WITH CHECK ((auth.uid() = owner_id));
              `,
            },
          ],
        }),
      })
      expect(applyRes.status).toBe(200)
      const applyJson = (await applyRes.json()) as {
        applied: string[]
        types: string
        rlsSummary: { missingRlsTables: string[]; tables: Array<{ table: string; rlsEnabled: boolean }> }
      }
      expect(applyJson.applied).toEqual(['20260101000000_projects'])
      expect(applyJson.types).toContain('projects:')
      expect(applyJson.rlsSummary.missingRlsTables).toContain('public.unprotected_logs')
      expect(applyJson.rlsSummary.missingRlsTables).not.toContain('public.projects')

      const schemaRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/schema?schema=public')
      expect(schemaRes.status).toBe(200)
      const schemaJson = (await schemaRes.json()) as { missingRlsTables: string[] }
      expect(schemaJson.missingRlsTables).toContain('public.unprotected_logs')

      const matrixRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/rls-matrix', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          spec: {
            roles: [
              { label: 'anon', role: 'anon', jwtClaims: { role: 'anon' } },
              {
                label: 'user_a',
                role: 'authenticated',
                jwtClaims: { role: 'authenticated', sub: '11111111-1111-4111-8111-111111111111' },
              },
              {
                label: 'user_b',
                role: 'authenticated',
                jwtClaims: { role: 'authenticated', sub: '22222222-2222-4222-8222-222222222222' },
              },
            ],
            tables: [
              {
                schema: 'public',
                table: 'projects',
                seedSql: {
                  sql: `INSERT INTO public.projects (owner_id, name) VALUES ('11111111-1111-4111-8111-111111111111', 'Alpha')`,
                },
                probes: {
                  select: { sql: 'SELECT * FROM public.projects' },
                },
                expectations: {
                  anon: { select: 'deny' },
                  user_a: { select: 'allow' },
                  user_b: { select: 'empty' },
                },
              },
            ],
          },
        }),
      })
      expect(matrixRes.status).toBe(200)
      const matrixJson = (await matrixRes.json()) as { passed: boolean; total: number; failedCount: number }
      expect(matrixJson.passed).toBe(true)
      expect(matrixJson.total).toBe(3)
      expect(matrixJson.failedCount).toBe(0)

      // Trigger a 404/403 and inspect debug/errors
      await backend.fetch('http://127.0.0.1/rest/v1/projects', {
        headers: { apikey: backend.anonKey, authorization: `Bearer ${backend.anonKey}` },
      })
      const errorsRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/errors')
      expect(errorsRes.status).toBe(200)
      const errorsJson = (await errorsRes.json()) as {
        failedTraces: Array<{ status: number }>
        rlsDiagnostics: Array<{ table: string | null }>
        appHostServices: Array<{ name: string; status: string; stderrLines: string[] }>
      }
      expect(errorsJson.failedTraces.length).toBeGreaterThanOrEqual(1)
      expect(errorsJson.rlsDiagnostics.some((d) => d.table === 'projects')).toBe(true)
      const failingSvc = errorsJson.appHostServices.find((s) => s.name === 'failing-ui')
      expect(failingSvc?.status).toBe('crashed')
      expect(failingSvc?.stderrLines.some((l) => l.includes('vite boot error'))).toBe(true)
    } finally {
      await backend.close()
    }
  })

  test('disables all /_supacloud/debug/* endpoints on network-exposed hosts', async () => {
    const backend = await createBackend({
      memory: true,
      host: '0.0.0.0',
      jwtSecret: 'a-strong-32-character-secret-for-test-only-01',
      log: () => {},
    })
    try {
      for (const path of [
        '/_supacloud/debug/rls',
        '/_supacloud/debug/schema',
        '/_supacloud/debug/errors',
      ]) {
        const res = await backend.fetch(`http://127.0.0.1${path}`)
        expect(res.status).toBe(403)
      }
      const postRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/test-as-user', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: '/rest/v1/' }),
      })
      expect(postRes.status).toBe(403)
    } finally {
      await backend.close()
    }
  })
})
