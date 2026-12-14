import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { quoteIdent, type Database } from './runtime/db/database.js'

const PG_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
const CHECKPOINT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/

function assertIdentifier(value: string, label: string): string {
  if (!PG_IDENTIFIER.test(value)) {
    throw new TypeError(`Invalid PostgreSQL ${label}: ${JSON.stringify(value)}`)
  }
  return value
}

export interface LogicalDbTableSnapshot {
  schema: string
  table: string
  columns: string[]
  columnTypes?: Record<string, string>
  rows: Record<string, unknown>[]
}

export interface LogicalDbSnapshot {
  format: 'supacloud-logical-db-checkpoint'
  version: 1
  capturedAt: string
  schema: string
  migrations: Array<{
    version: string
    name: string | null
    statements: string[] | null
  }>
  tables: LogicalDbTableSnapshot[]
}

export interface CodeDbCheckpointRecord {
  id: string
  label: string
  turnId?: string
  createdAt: string
  gitCommitSha: string
  gitTreeSha: string
  dbMode: 'logical_db' | 'none'
  dbSnapshotPath: string | null
  tablesCount: number
  totalRows: number
}

export interface CodeDbRollbackResult {
  rolledBackTo: CodeDbCheckpointRecord
  safetyCheckpoint: CodeDbCheckpointRecord | null
  restoredFiles: boolean
  restoredDb: boolean
  restoredTables: number
  restoredRows: number
}

export async function captureLogicalDbSnapshot(
  db: Database,
  schema = 'public'
): Promise<LogicalDbSnapshot> {
  assertIdentifier(schema, 'schema')

  const migRes = await db.query<{
    version: string
    name: string | null
    statements: string[] | null
  }>(
    `SELECT version, name, statements
     FROM supabase_migrations.schema_migrations
     ORDER BY version`
  )

  const tablesRes = await db.query<{ relname: string }>(
    `SELECT c.relname
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1
       AND c.relkind = 'r'
       AND c.relname <> 'supacloud_pgredis_kv'
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
         WHERE d.classid = 'pg_class'::regclass
           AND d.objid = c.oid
           AND d.deptype = 'e'
       )
     ORDER BY c.relname`,
    [schema]
  )

  const tables: LogicalDbTableSnapshot[] = []
  for (const t of tablesRes.rows) {
    const colRes = await db.query<{ attname: string; udt_name: string }>(
      `SELECT a.attname, ty.typname AS udt_name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_type ty ON ty.oid = a.atttypid
       WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
      [schema, t.relname]
    )
    const columns = colRes.rows.map((c) => c.attname)
    const columnTypes: Record<string, string> = {}
    for (const c of colRes.rows) {
      columnTypes[c.attname] = c.udt_name
    }
    const rowsRes = await db.query<Record<string, unknown>>(
      `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(t.relname)}`
    )
    tables.push({
      schema,
      table: t.relname,
      columns,
      columnTypes,
      rows: rowsRes.rows,
    })
  }

  return {
    format: 'supacloud-logical-db-checkpoint',
    version: 1,
    capturedAt: new Date().toISOString(),
    schema,
    migrations: migRes.rows.map((m) => ({
      version: m.version,
      name: m.name ?? null,
      statements: Array.isArray(m.statements) ? m.statements : null,
    })),
    tables,
  }
}

export async function restoreLogicalDbSnapshot(
  db: Database,
  snapshot: LogicalDbSnapshot
): Promise<{ restoredTables: number; restoredRows: number }> {
  if (snapshot.format !== 'supacloud-logical-db-checkpoint' || snapshot.version !== 1) {
    throw new Error('Unsupported logical DB snapshot format')
  }
  assertIdentifier(snapshot.schema, 'schema')
  for (const t of snapshot.tables) {
    assertIdentifier(t.schema, 'schema')
    assertIdentifier(t.table, 'table')
    for (const col of t.columns) {
      assertIdentifier(col, 'column')
    }
  }

  let restoredTables = 0
  let restoredRows = 0

  await db.engine.transaction(async (tx) => {
    const currentTablesRes = await tx.query<{ relname: string }>(
      `SELECT c.relname
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1
         AND c.relkind = 'r'
         AND c.relname <> 'supacloud_pgredis_kv'
         AND NOT EXISTS (
           SELECT 1 FROM pg_depend d
           WHERE d.classid = 'pg_class'::regclass
             AND d.objid = c.oid
             AND d.deptype = 'e'
         )`,
      [snapshot.schema]
    )

    const snapshotTableSet = new Set(snapshot.tables.map((t) => t.table))
    for (const row of currentTablesRes.rows) {
      if (!snapshotTableSet.has(row.relname)) {
        await tx.query(
          `DROP TABLE IF EXISTS ${quoteIdent(snapshot.schema)}.${quoteIdent(row.relname)} CASCADE`
        )
      }
    }

    const remainingRes = await tx.query<{ relname: string }>(
      `SELECT c.relname
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind = 'r'`,
      [snapshot.schema]
    )
    const existingSet = new Set(remainingRes.rows.map((r) => r.relname))
    const tablesToRestore = snapshot.tables.filter((t) => existingSet.has(t.table))

    if (tablesToRestore.length > 0) {
      const truncateTargets = tablesToRestore
        .map((t) => `${quoteIdent(t.schema)}.${quoteIdent(t.table)}`)
        .join(', ')
      await tx.query(`TRUNCATE TABLE ${truncateTargets} RESTART IDENTITY CASCADE`)
    }

    // Insert tables in multiple passes so FK parent rows land before child rows
    let pending = [...tablesToRestore]
    const maxPasses = Math.max(1, pending.length)
    for (let pass = 0; pass < maxPasses && pending.length > 0; pass++) {
      const nextPending: LogicalDbTableSnapshot[] = []
      let progressed = false

      for (const tableSnap of pending) {
        if (tableSnap.rows.length === 0 || tableSnap.columns.length === 0) {
          restoredTables += 1
          progressed = true
          continue
        }

        const cols = tableSnap.columns
        const colList = cols.map((c) => quoteIdent(c)).join(', ')
        const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ')
        const insertSql = `INSERT INTO ${quoteIdent(tableSnap.schema)}.${quoteIdent(tableSnap.table)} (${colList}) VALUES (${placeholders})`

        await tx.query('SAVEPOINT cp_restore_table')
        try {
          for (const row of tableSnap.rows) {
            const params = cols.map((col) => {
              const val = row[col]
              const udt = tableSnap.columnTypes?.[col]
              if (val !== null && val !== undefined && (udt === 'json' || udt === 'jsonb') && typeof val !== 'string') {
                return JSON.stringify(val)
              }
              return val
            })
            await tx.query(insertSql, params)
          }
          await tx.query('RELEASE SAVEPOINT cp_restore_table')
          restoredTables += 1
          restoredRows += tableSnap.rows.length
          progressed = true
        } catch (err) {
          await tx.query('ROLLBACK TO SAVEPOINT cp_restore_table')
          await tx.query('RELEASE SAVEPOINT cp_restore_table')
          if (pass === maxPasses - 1) {
            throw err
          }
          nextPending.push(tableSnap)
        }
      }

      if (!progressed && nextPending.length > 0) {
        // One final run will rethrow the concrete FK/constraint error
        pending = nextPending
      } else {
        pending = nextPending
      }
    }

    await tx.query('DELETE FROM supabase_migrations.schema_migrations')
    for (const mig of snapshot.migrations) {
      await tx.query(
        'INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES ($1, $2, $3)',
        [mig.version, mig.name, mig.statements]
      )
    }
  })

  db.invalidateSchemaCache()
  return { restoredTables, restoredRows }
}

function runGit(
  projectDir: string,
  args: string[],
  envOverrides?: Record<string, string>
): string {
  const proc = Bun.spawnSync(['git', '-C', projectDir, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: process.env['GIT_AUTHOR_NAME'] || 'SupaCloud Checkpoint',
      GIT_AUTHOR_EMAIL: process.env['GIT_AUTHOR_EMAIL'] || 'checkpoint@supacloud.local',
      GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] || 'SupaCloud Checkpoint',
      GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] || 'checkpoint@supacloud.local',
      ...(envOverrides ?? {}),
    },
  })
  if (proc.exitCode !== 0) {
    const err = proc.stderr.toString('utf8').trim()
    throw new Error(err || `git ${args.join(' ')} failed with code ${proc.exitCode}`)
  }
  return proc.stdout.toString('utf8').trim()
}

function assertGitWorkspace(projectDir: string): void {
  const inside = runGit(projectDir, ['rev-parse', '--is-inside-work-tree'])
  if (inside !== 'true') {
    throw new Error(`Checkpoint requires a Git repository at ${projectDir}`)
  }
}

export async function captureGitWorkspaceTree(
  projectDir: string,
  checkpointId: string,
  label: string
): Promise<{ gitTreeSha: string; gitCommitSha: string }> {
  if (!CHECKPOINT_ID_RE.test(checkpointId)) {
    throw new Error(`Invalid checkpoint id: ${checkpointId}`)
  }
  assertGitWorkspace(projectDir)
  const tempDir = await mkdtemp(join(tmpdir(), 'supacloud-git-cp-'))
  const tempIndex = join(tempDir, 'index')
  try {
    runGit(
      projectDir,
      ['add', '-A', '--', '.', ':!.supacloud-lite', ':!node_modules'],
      { GIT_INDEX_FILE: tempIndex }
    )
    const gitTreeSha = runGit(projectDir, ['write-tree'], { GIT_INDEX_FILE: tempIndex })
    if (!GIT_SHA_RE.test(gitTreeSha)) {
      throw new Error(`Unexpected git tree SHA: ${gitTreeSha}`)
    }
    const cleanLabel = label.replace(/[\r\n\0]+/g, ' ').slice(0, 120)
    const gitCommitSha = runGit(projectDir, [
      'commit-tree',
      gitTreeSha,
      '-m',
      `supacloud-checkpoint:${checkpointId} ${cleanLabel}`,
    ])
    runGit(projectDir, ['update-ref', `refs/supacloud/checkpoints/${checkpointId}`, gitCommitSha])
    return { gitTreeSha, gitCommitSha }
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

export async function restoreGitWorkspaceTree(
  projectDir: string,
  gitTreeSha: string
): Promise<void> {
  if (!GIT_SHA_RE.test(gitTreeSha)) {
    throw new Error(`Invalid gitTreeSha: ${gitTreeSha}`)
  }
  assertGitWorkspace(projectDir)

  const targetFilesRaw = runGit(projectDir, ['ls-tree', '-r', '-z', '--name-only', gitTreeSha])
  const targetFiles = new Set(targetFilesRaw.split('\0').filter(Boolean))

  const currentFilesRaw = runGit(projectDir, [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
  ])
  for (const relPath of currentFilesRaw.split('\0').filter(Boolean)) {
    if (
      relPath === '.git' ||
      relPath.startsWith('.git/') ||
      relPath === '.supacloud-lite' ||
      relPath.startsWith('.supacloud-lite/') ||
      relPath === 'node_modules' ||
      relPath.startsWith('node_modules/')
    ) {
      continue
    }
    if (!targetFiles.has(relPath)) {
      const absPath = join(projectDir, relPath)
      if (existsSync(absPath)) {
        await unlink(absPath).catch(() => {})
      }
    }
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'supacloud-git-restore-'))
  const tempIndex = join(tempDir, 'index')
  try {
    runGit(projectDir, ['read-tree', gitTreeSha], { GIT_INDEX_FILE: tempIndex })
    // Keep stored blob bytes. Windows runners often set core.autocrlf=true, which would rewrite LF to CRLF.
    runGit(projectDir, ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'checkout-index', '-a', '-f'], { GIT_INDEX_FILE: tempIndex })
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

function checkpointsDir(projectDir: string): string {
  return join(resolve(projectDir), '.supacloud-lite', 'checkpoints')
}

function checkpointsIndexPath(projectDir: string): string {
  return join(checkpointsDir(projectDir), 'index.json')
}

export async function listCodeDbCheckpoints(projectDir: string): Promise<CodeDbCheckpointRecord[]> {
  const indexPath = checkpointsIndexPath(projectDir)
  if (!existsSync(indexPath)) return []
  const parsed = JSON.parse(await readFile(indexPath, 'utf8')) as unknown
  if (!Array.isArray(parsed)) return []
  return [...(parsed as CodeDbCheckpointRecord[])].reverse()
}

async function appendCheckpointRecord(
  projectDir: string,
  record: CodeDbCheckpointRecord
): Promise<void> {
  const dir = checkpointsDir(projectDir)
  await mkdir(dir, { recursive: true })
  const indexPath = checkpointsIndexPath(projectDir)
  let existing: CodeDbCheckpointRecord[] = []
  if (existsSync(indexPath)) {
    const parsed = JSON.parse(await readFile(indexPath, 'utf8')) as unknown
    if (Array.isArray(parsed)) existing = parsed as CodeDbCheckpointRecord[]
  }
  existing.push(record)
  await writeFile(indexPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8')
}

export async function createCodeDbCheckpoint(options: {
  projectDir: string
  label?: string
  turnId?: string
  db?: Database
  dbSnapshot?: LogicalDbSnapshot | null
  schema?: string
}): Promise<CodeDbCheckpointRecord> {
  const projectDir = resolve(options.projectDir)
  const id = `cp_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`
  const label = options.label?.trim() || `Checkpoint ${id}`

  const { gitTreeSha, gitCommitSha } = await captureGitWorkspaceTree(projectDir, id, label)

  let snapshot: LogicalDbSnapshot | null = options.dbSnapshot ?? null
  if (!snapshot && options.db) {
    snapshot = await captureLogicalDbSnapshot(options.db, options.schema ?? 'public')
  }

  let dbSnapshotPath: string | null = null
  let tablesCount = 0
  let totalRows = 0
  if (snapshot) {
    const dir = checkpointsDir(projectDir)
    await mkdir(dir, { recursive: true })
    const relPath = join('.supacloud-lite', 'checkpoints', `${id}.db.json`).replaceAll('\\', '/')
    await writeFile(join(projectDir, relPath), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
    dbSnapshotPath = relPath
    tablesCount = snapshot.tables.length
    totalRows = snapshot.tables.reduce((sum, t) => sum + t.rows.length, 0)
  }

  const record: CodeDbCheckpointRecord = {
    id,
    label,
    ...(options.turnId ? { turnId: options.turnId } : {}),
    createdAt: new Date().toISOString(),
    gitCommitSha,
    gitTreeSha,
    dbMode: snapshot ? 'logical_db' : 'none',
    dbSnapshotPath,
    tablesCount,
    totalRows,
  }
  await appendCheckpointRecord(projectDir, record)
  return record
}

export async function rollbackCodeDbCheckpoint(options: {
  projectDir: string
  checkpointId: string
  db?: Database
  restoreRemoteDb?: (snapshot: LogicalDbSnapshot) => Promise<{ restoredTables: number; restoredRows: number }>
  captureRemoteDb?: () => Promise<LogicalDbSnapshot | null>
  createSafetyCheckpoint?: boolean
}): Promise<CodeDbRollbackResult> {
  const projectDir = resolve(options.projectDir)
  const all = await listCodeDbCheckpoints(projectDir)
  const target = all.find((c) => c.id === options.checkpointId)
  if (!target) {
    throw new Error(`Checkpoint not found: ${options.checkpointId}`)
  }

  let safetyCheckpoint: CodeDbCheckpointRecord | null = null
  if (options.createSafetyCheckpoint !== false) {
    const safetySnapshot = options.captureRemoteDb ? await options.captureRemoteDb() : null
    safetyCheckpoint = await createCodeDbCheckpoint({
      projectDir,
      label: `pre-rollback:${target.id}`,
      db: options.db,
      dbSnapshot: safetySnapshot,
    })
  }

  await restoreGitWorkspaceTree(projectDir, target.gitTreeSha)

  let restoredDb = false
  let restoredTables = 0
  let restoredRows = 0
  if (target.dbSnapshotPath) {
    const absSnapshot = resolve(projectDir, target.dbSnapshotPath)
    const snapshot = JSON.parse(await readFile(absSnapshot, 'utf8')) as LogicalDbSnapshot
    if (options.db) {
      const res = await restoreLogicalDbSnapshot(options.db, snapshot)
      restoredDb = true
      restoredTables = res.restoredTables
      restoredRows = res.restoredRows
    } else if (options.restoreRemoteDb) {
      const res = await options.restoreRemoteDb(snapshot)
      restoredDb = true
      restoredTables = res.restoredTables
      restoredRows = res.restoredRows
    }
  }

  return {
    rolledBackTo: target,
    safetyCheckpoint,
    restoredFiles: true,
    restoredDb,
    restoredTables,
    restoredRows,
  }
}
