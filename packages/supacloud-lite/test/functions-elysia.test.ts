import { expect, test } from 'bun:test'
import { testTimeout } from './helpers/timeouts.js'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startProjectServer } from '../src/project-runtime.js'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

test('loads a route-aware framework function with framework profile and routes function-local paths', async () => {
  const projectDir = await mkdtemp(join(tmpdir(), 'supacloud-lite-framework-'))
  await symlink(join(packageRoot, 'node_modules'), join(projectDir, 'node_modules'))
  await mkdir(join(projectDir, 'supabase', 'functions', 'api'), { recursive: true })
  await writeFile(
    join(projectDir, 'supabase', 'config.toml'),
    `[functions.api]\nframework = "fetch"\nverify_jwt = false\n`
  )
  await writeFile(
    join(projectDir, 'supabase', 'functions', 'api', 'index.ts'),
    `import { createBunNativeRouter } from '@supacloud/host/router'\n` +
      `export default createBunNativeRouter()\n` +
      `  .get('/', () => ({ root: true }))\n` +
      `  .get('/cases/:id', ({ params }) => ({ id: params.id }))\n` +
      `  .post('/cases', ({ body }) => ({ created: body }), { parse: 'json' })\n`
  )

  try {
    const running = await startProjectServer({ projectDir, port: 0, log: () => {} })
    try {
      const rootRes = await fetch(`${running.url}/functions/v1/api`)
      expect(rootRes.status).toBe(200)
      expect(await rootRes.json()).toEqual({ root: true })

      const nested = await fetch(`${running.url}/functions/v1/api/cases/42`)
      expect(nested.status).toBe(200)
      expect(await nested.json()).toEqual({ id: '42' })

      const posted = await fetch(`${running.url}/functions/v1/api/cases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'hello' }),
      })
      expect(posted.status).toBe(200)
      expect(await posted.json()).toEqual({ created: { title: 'hello' } })
    } finally {
      await running.close()
    }
  } finally {
    await rm(projectDir, { recursive: true, force: true })
  }
}, testTimeout(60_000))
