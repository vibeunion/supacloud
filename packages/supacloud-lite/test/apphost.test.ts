import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackend } from '../src/runtime/index.js'
import { AppHostOrchestrator, createAppHostTestHarness, loadAppHostManifest } from '../src/apphost.js'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('supacloud-lite AppHost multi-process orchestrator & OTLP trace ingest', () => {
  test('starts child process with injected env, exposes Studio service API + restart, and ingests OTLP traces', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supacloud-apphost-'))
    tempDirs.push(dir)
    writeFileSync(
      join(dir, 'supacloud.apphost.json'),
      JSON.stringify({
        services: [
          {
            name: 'sample-worker',
            command: process.execPath,
            args: ['-e', 'console.log("BOOT_URL=" + process.env.SUPABASE_URL); setInterval(() => {}, 5000);'],
          },
        ],
      }),
    )

    const manifest = await loadAppHostManifest(dir)
    expect(manifest?.services).toHaveLength(1)

    const appHost = new AppHostOrchestrator({
      manifest: manifest!,
      projectDir: dir,
      apiUrl: 'http://127.0.0.1:54321',
      anonKey: 'anon-test-key',
    })
    const backend = await createBackend({ host: '127.0.0.1', log: () => {}, appHost })
    appHost.startAll()

    try {
      // Wait briefly for child process stdout to emit BOOT_URL
      let snapshot = appHost.snapshot()
      for (let i = 0; i < 20 && !snapshot[0]?.recentLogs.some((l) => l.includes('BOOT_URL=')); i += 1) {
        await new Promise((r) => setTimeout(r, 50))
        snapshot = appHost.snapshot()
      }
      expect(snapshot[0]?.status).toBe('running')
      expect(snapshot[0]?.recentLogs.some((l) => l.includes('BOOT_URL=http://127.0.0.1:54321'))).toBe(true)

      const servicesRes = await backend.fetch('http://127.0.0.1/_supacloud/studio/api/services')
      expect(servicesRes.status).toBe(200)
      const servicesJson = (await servicesRes.json()) as { services: Array<{ name: string; status: string }> }
      expect(servicesJson.services[0]?.name).toBe('sample-worker')

      const restartRes = await backend.fetch('http://127.0.0.1/_supacloud/studio/api/services/sample-worker/restart', {
        method: 'POST',
      })
      expect(restartRes.status).toBe(200)
      expect(appHost.snapshot()[0]?.restarts).toBe(1)

      const traceRes = await backend.fetch('http://127.0.0.1/_supacloud/v1/traces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'sample-worker' } }] },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: '11112222333344445555666677778888',
                      spanId: '1111222233334444',
                      name: 'worker.tick',
                      startTimeUnixNano: '1700000000000000000',
                      endTimeUnixNano: '1700000000045000000',
                    },
                  ],
                },
              ],
            },
          ],
        }),
      })
      expect(traceRes.status).toBe(200)
      expect(((await traceRes.json()) as { accepted: number }).accepted).toBe(1)
      const list = backend.traces.list({ traceId: '11112222333344445555666677778888' })
      expect(list[0]?.name).toContain('[sample-worker] worker.tick')
    } finally {
      await backend.close()
    }
  })

  test('createAppHostTestHarness boots zero-Docker HTTP+PGlite server, child service OTLP spans, and N+1 assertion', async () => {
    const harness = await createAppHostTestHarness({
      seedSql: `
        CREATE TABLE public.harness_items (id integer PRIMARY KEY, label text NOT NULL);
        INSERT INTO public.harness_items (id, label) VALUES (1, 'alpha');
        GRANT SELECT ON public.harness_items TO anon, authenticated, service_role;
      `,
      services: [
        {
          name: 'otlp-emitter',
          command: process.execPath,
          args: [
            '-e',
            `
            const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
            fetch(endpoint, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                resourceSpans: [{
                  resource: { attributes: [{ key: 'service.name', value: { stringValue: 'otlp-emitter' } }] },
                  scopeSpans: [{
                    spans: [{
                      traceId: 'aaaa1111bbbb2222cccc3333dddd4444',
                      spanId: '1111222233334444',
                      name: 'db.select.items',
                      startTimeUnixNano: '1700000001000000000',
                      endTimeUnixNano: '1700000001012000000',
                    }],
                  }],
                }],
              }),
            }).catch(() => {});
            setInterval(() => {}, 5000);
            `,
          ],
        },
      ],
    })

    try {
      await harness.waitForService('otlp-emitter')
      const res = await harness.fetchApi('/rest/v1/harness_items?select=id,label', {
        headers: { traceparent: '00-cccc1111dddd2222eeee3333ffff4444-1111222233334444-01' },
      })
      expect(res.status).toBe(200)
      const rows = (await res.json()) as Array<{ id: number; label: string }>
      expect(rows).toEqual([{ id: 1, label: 'alpha' }])

      // Wait briefly for child process OTLP POST
      let spans = harness.getTraces()
      for (let i = 0; i < 30 && !spans.some((s) => s.traceId === 'aaaa1111bbbb2222cccc3333dddd4444'); i += 1) {
        await new Promise((r) => setTimeout(r, 40))
        spans = harness.getTraces()
      }
      expect(spans.some((s) => s.traceId === 'aaaa1111bbbb2222cccc3333dddd4444')).toBe(true)

      harness.assertNoNPlusOne({ maxRepeatsPerTrace: 2 })

      // Simulate N+1 storm under one traceId -> assertNoNPlusOne throws
      for (let i = 0; i < 3; i += 1) {
        await harness.fetchApi('/rest/v1/harness_items?select=id', {
          headers: { traceparent: '00-99991111222233334444555566667777-1111222233334444-01' },
        })
      }
      expect(() => harness.assertNoNPlusOne({ maxRepeatsPerTrace: 2 })).toThrow('N+1 trace assertion failed')
    } finally {
      await harness.dispose()
    }
  })
})
