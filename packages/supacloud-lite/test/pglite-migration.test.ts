import { expect, test } from 'bun:test'
import { readFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite as LegacyPGlite } from '@electric-sql/pglite-v18'
import { createPgliteEngine } from '../src/runtime/db/pglite-engine.js'
import { STANDALONE_PGLITE_ASSETS } from '../src/standalone-assets-protocol.js'
import {
  PGLITE_POSTGRES_MAJOR,
  PgliteDataDirVersionError,
  migratePgliteDataDir,
  pgliteDataDirMajor,
  pgliteDataDirNeedsMigration,
} from '../src/runtime/db/pglite-migration.js'

test('refuses to open a PostgreSQL 18 PGlite directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'supacloud-lite-pglite18-guard-'))
  const dataDir = join(root, 'db')
  try {
    const legacy = new LegacyPGlite(dataDir)
    await legacy.waitReady
    await legacy.close()
    expect(await pgliteDataDirMajor(dataDir)).toBe(18)
    await expect(createPgliteEngine(dataDir)).rejects.toBeInstanceOf(PgliteDataDirVersionError)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

test('tracks the PostgreSQL major shipped by the installed PGlite', async () => {
  const engine = await createPgliteEngine()
  try {
    const version = await engine.query<{ server_version: string }>('show server_version')
    expect(Number.parseInt(version.rows[0]!.server_version, 10)).toBe(PGLITE_POSTGRES_MAJOR)
  } finally {
    await engine.close()
  }
}, 60_000)

test('tells standalone operators to migrate through the npm package', async () => {
  const root = await mkdtemp(join(tmpdir(), 'supacloud-lite-pglite18-standalone-'))
  const dataDir = join(root, 'db')
  const globals = globalThis as typeof globalThis & Record<symbol, unknown>
  const previous = globals[STANDALONE_PGLITE_ASSETS]
  try {
    const legacy = new LegacyPGlite(dataDir)
    await legacy.waitReady
    await legacy.close()
    globals[STANDALONE_PGLITE_ASSETS] = {}
    await expect(migratePgliteDataDir({ dataDir, stateDir: root })).rejects.toThrow('bunx @supacloud/lite upgrade')
  } finally {
    if (previous === undefined) delete globals[STANDALONE_PGLITE_ASSETS]
    else globals[STANDALONE_PGLITE_ASSETS] = previous
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

test('migrates a PostgreSQL 18 PGlite directory to the current major', async () => {
  const root = await mkdtemp(join(tmpdir(), 'supacloud-lite-pglite18-migrate-'))
  const dataDir = join(root, 'db')
  try {
    const legacy = new LegacyPGlite(dataDir)
    await legacy.waitReady
    await legacy.exec(`
      create table public.legacy_items (id integer primary key, label text not null);
      insert into public.legacy_items values (1, 'kept');
    `)
    await legacy.close()

    const result = await migratePgliteDataDir({ dataDir, stateDir: root })
    expect(result).toMatchObject({ fromMajor: 18, toMajor: PGLITE_POSTGRES_MAJOR })
    expect(result?.backupDir).toContain('.pg18-')
    expect((await readFile(join(result!.backupDir, 'PG_VERSION'), 'utf8')).trim()).toBe('18')
    expect(await pgliteDataDirMajor(dataDir)).toBe(PGLITE_POSTGRES_MAJOR)
    expect(await pgliteDataDirNeedsMigration(dataDir)).toBe(false)

    const engine = await createPgliteEngine(dataDir)
    try {
      expect((await engine.query<{ label: string }>('select label from public.legacy_items')).rows).toEqual([
        { label: 'kept' },
      ])
    } finally {
      await engine.close()
    }

    expect(await migratePgliteDataDir({ dataDir, stateDir: root })).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)