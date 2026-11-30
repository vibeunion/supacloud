/**
 * PGlite stores a full PostgreSQL data directory. A PGlite upgrade that bumps
 * the PostgreSQL major version cannot open an older directory, so Lite needs a
 * logical dump/restore hop before the regular upgrade can continue.
 *
 * PostgreSQL 18 was shipped by PGlite 0.5.x; this build uses PostgreSQL 19.
 * The legacy packages below are dependencies only of the migration command;
 * the normal runtime never imports them.
 */
import { rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireDataDirLock } from './data-dir-lock.js'
import { STANDALONE_PGLITE_ASSETS } from '../../standalone-assets-protocol.js'

export const PGLITE_POSTGRES_MAJOR = 19
const LEGACY_POSTGRES_MAJOR = 18

export class PgliteDataDirVersionError extends Error {
  constructor(
    readonly dataDir: string,
    readonly foundMajor: number,
    readonly expectedMajor: number,
  ) {
    super(
      `PGlite data directory ${dataDir} uses PostgreSQL ${foundMajor}, ` +
        `but this build uses PostgreSQL ${expectedMajor}. ` +
        'Stop Lite and run "supacloud-lite upgrade" from the npm package to migrate it. ' +
        'Standalone binaries cannot migrate an existing PGlite directory in place; ' +
        'run "bunx @supacloud/lite upgrade --project-dir <dir>" once, then restart the standalone binary.',
    )
    this.name = 'PgliteDataDirVersionError'
  }
}

export interface PgliteMigrationResult {
  backupDir: string
  fromMajor: number
  toMajor: number
}

/** Read the PostgreSQL major recorded by PGlite, or undefined for a new directory. */
export async function pgliteDataDirMajor(dataDir: string): Promise<number | undefined> {
  try {
    const raw = await Bun.file(join(dataDir, 'PG_VERSION')).text()
    const major = Number.parseInt(raw.trim(), 10)
    return Number.isInteger(major) ? major : undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Fail closed instead of letting PGlite emit an opaque initialization error. */
export async function assertPgliteDataDirCompatible(dataDir?: string): Promise<void> {
  if (!dataDir) return
  const major = await pgliteDataDirMajor(dataDir)
  if (major !== undefined && major !== PGLITE_POSTGRES_MAJOR) {
    throw new PgliteDataDirVersionError(dataDir, major, PGLITE_POSTGRES_MAJOR)
  }
}

/**
 * Migrate a PostgreSQL 18 PGlite directory to the current PostgreSQL major.
 * The old directory is retained as a sibling backup. This is a no-op for new
 * directories, current directories, and directories already migrated.
 */
export async function migratePgliteDataDir(options: {
  dataDir: string
  stateDir: string
}): Promise<PgliteMigrationResult | undefined> {
  const fromMajor = await pgliteDataDirMajor(options.dataDir)
  if (fromMajor === undefined || fromMajor === PGLITE_POSTGRES_MAJOR) return undefined
  if (fromMajor !== LEGACY_POSTGRES_MAJOR) {
    throw new PgliteDataDirVersionError(options.dataDir, fromMajor, PGLITE_POSTGRES_MAJOR)
  }
  if ((globalThis as typeof globalThis & Record<symbol, unknown>)[STANDALONE_PGLITE_ASSETS] !== undefined) {
    throw new PgliteDataDirVersionError(options.dataDir, fromMajor, PGLITE_POSTGRES_MAJOR)
  }

  const releaseLock = await acquireDataDirLock(options.dataDir, 'PGlite migration')
  let legacy: { close: () => Promise<void> } | undefined
  const stagingDir = join(options.stateDir, `.pglite-pg${PGLITE_POSTGRES_MAJOR}-migration-${crypto.randomUUID()}`)
  try {
    const [{ PGlite: LegacyPGlite }, legacyExtensions, { pgDump }, currentExtensions] = await Promise.all([
      import('@electric-sql/pglite-v18'),
      loadLegacyExtensions(),
      import('@electric-sql/pglite-tools-v18'),
      loadCurrentExtensions(),
    ])
    const old = new LegacyPGlite(options.dataDir, { extensions: legacyExtensions } as never)
    legacy = old
    await old.waitReady
    const dump = await pgDump({
      pg: old as never,
      args: ['--no-owner', '--no-privileges', '--inserts', '--clean', '--if-exists'],
    })
    const sql = await dump.text()
    await old.close()
    legacy = undefined

    await rm(stagingDir, { recursive: true, force: true })
    const { PGlite } = await import('@electric-sql/pglite')
    const next = new PGlite(stagingDir, { extensions: currentExtensions })
    try {
      await next.waitReady
      await next.exec(sql)
      // pg_dump leaves search_path empty in the restoring session. Lite sets it
      // again during bootstrap, but reset it here so the migration boundary is
      // self-contained for callers and tests.
      await next.exec('reset search_path')
    } finally {
      await next.close()
    }

    const backupDir = `${options.dataDir}.pg${fromMajor}-${timestamp()}`
    await rename(options.dataDir, backupDir)
    try {
      await rename(stagingDir, options.dataDir)
    } catch (error) {
      await rename(backupDir, options.dataDir).catch(() => {})
      throw error
    }
    return { backupDir, fromMajor, toMajor: PGLITE_POSTGRES_MAJOR }
  } finally {
    if (legacy) await legacy.close().catch(() => {})
    await rm(stagingDir, { recursive: true, force: true })
    await releaseLock()
  }
}

async function loadLegacyExtensions() {
  const [vector, postgis, pg_textsearch, pgmq] = await Promise.all([
    import('@electric-sql/pglite-pgvector-v18').then((module) => module.vector),
    import('@electric-sql/pglite-postgis-v18').then((module) => module.postgis),
    import('@electric-sql/pglite-pg_textsearch-v18').then((module) => module.pg_textsearch),
    import('@electric-sql/pglite-pgmq-v18').then((module) => module.pgmq),
  ])
  return { vector, postgis, pg_textsearch, pgmq }
}

async function loadCurrentExtensions() {
  const [vector, postgis, pg_textsearch, pgmq] = await Promise.all([
    import('@electric-sql/pglite-pgvector').then((module) => module.vector),
    import('@electric-sql/pglite-postgis').then((module) => module.postgis),
    import('@electric-sql/pglite-pg_textsearch').then((module) => module.pg_textsearch),
    import('@electric-sql/pglite-pgmq').then((module) => module.pgmq),
  ])
  return { vector, postgis, pg_textsearch, pgmq }
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/** Used by doctor/status diagnostics without opening the database. */
export async function pgliteDataDirNeedsMigration(dataDir?: string): Promise<boolean> {
  if (!dataDir) return false
  const major = await pgliteDataDirMajor(dataDir)
  return major !== undefined && major !== PGLITE_POSTGRES_MAJOR
}
