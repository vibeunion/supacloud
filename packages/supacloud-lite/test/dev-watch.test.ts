import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runZModelCatalogSync, startDevWatchLoop } from '../src/dev-watch.js'

const tempDirs: string[] = []

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for the dev watcher callback')
    await new Promise((r) => setTimeout(r, 20))
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('startDevWatchLoop app source and ZModel hot watch', () => {
  test('invokes onAppSourceChanged when src/features files or .zmodel files change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'supacloud-dev-watch-'))
    tempDirs.push(dir)
    await mkdir(join(dir, 'src', 'features', 'orders'), { recursive: true })
    await mkdir(join(dir, 'zenstack'), { recursive: true })
    await writeFile(
      join(dir, 'zenstack', 'schema.zmodel'),
      `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
model Order {
  id String @id
  title String
}
`,
    )
    await writeFile(join(dir, 'src', 'features', 'orders', 'orders.module.ts'), 'export const v = 1;\n')
    await new Promise((r) => setTimeout(r, 80))
    const directSync = await runZModelCatalogSync({ projectDir: dir })
    expect(directSync.synced, `ZModel sync unavailable: ${directSync.reason ?? 'unknown'}`).toBe(true)

    const observed: Array<string | null> = []
    const handle = startDevWatchLoop({
      projectDir: dir,
      debounceMs: 40,
      onAppSourceChanged: (changed) => {
        observed.push(changed)
      },
    })

    try {
      await writeFile(join(dir, 'src', 'features', 'orders', 'orders.test.ts'), '// ignored test edit\n')
      await new Promise((r) => setTimeout(r, 90))
      expect(observed.length).toBe(0)

      await writeFile(join(dir, 'src', 'features', 'orders', 'orders.module.ts'), 'export const v = 2;\n')
      await waitFor(() => observed.length >= 1)

      const countBeforeZmodel = observed.length
      await writeFile(
        join(dir, 'zenstack', 'schema.zmodel'),
        `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
model Order {
  id String @id
  title String
  priority Int @default(1)
}
`,
      )
      await waitFor(() => observed.length > countBeforeZmodel)
      expect(observed.some((entry) => entry === 'zenstack/schema.zmodel')).toBe(true)
    } finally {
      handle.close()
    }
  })
})
