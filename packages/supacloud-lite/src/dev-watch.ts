import { existsSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import type { Database } from './runtime/db/database.js'
import { generateTypes } from './runtime/index.js'

export interface ZModelSyncResult {
  synced: boolean
  reason?: 'no_zmodel' | 'compiler_unavailable'
  outDir: string
  files: string[]
  modelCount?: number
}

interface DataCatalogDoc {
  models: unknown[]
  [key: string]: unknown
}

interface CompilerCatalogModule {
  compileDataCatalog(input: {
    source: string
    schemaPath: string
    restExecution?: 'postrust' | 'lite'
    emitRestTypes?: boolean
    emitGraphqlSdl?: boolean
    emitGrants?: boolean
  }): Promise<DataCatalogDoc>
  generateRestTypesFromCatalog?(catalog: DataCatalogDoc): string
  generateGraphqlSdlFromCatalog?(catalog: DataCatalogDoc, options?: { role?: 'anon' | 'authenticated' | 'service_role' }): string
  generateModelSchemasFromCatalog?(catalog: DataCatalogDoc): string
  generateTypedCommandTxFromCatalog?(catalog: DataCatalogDoc): string
  emitCatalogGrants?(source: string, options?: { role?: 'anon' | 'authenticated' | 'service_role'; forceRls?: boolean }): Promise<{ sql: string }>
  loadSupacloudConfig?(cwd?: string): Promise<object>
  compileOptionsFromConfig?(
    config: object,
    cwd?: string,
    overrides?: { generateClient?: boolean; zmodel?: string; generateFeatureManifest?: boolean },
  ): object
  compileProject?(options: object): Promise<{
    diagnostics: Array<{ severity?: string; message?: string }>
    writtenFiles?: string[]
  }>
}

export interface AppCompileSyncResult {
  compiled: boolean
  errorCount: number
  written: string[]
  reason?: 'no_project' | 'compiler_unavailable'
}

function defaultZModelCandidates(projectDir: string, explicitPath?: string): string[] {
  if (explicitPath) return [resolve(projectDir, explicitPath)]
  return [
    join(projectDir, 'zenstack', 'schema.zmodel'),
    join(projectDir, 'prisma', 'schema.zmodel'),
    join(projectDir, 'schema.zmodel'),
  ]
}

async function loadCompilerModule(): Promise<CompilerCatalogModule | null> {
  try {
    return (await import('@supacloud/compiler')) as CompilerCatalogModule
  } catch {
    return null
  }
}

export async function runZModelCatalogSync(options: {
  projectDir: string
  schemaPath?: string
  outDir?: string
  appGeneratedDir?: string
  log?: (message: string) => void
}): Promise<ZModelSyncResult> {
  const outDir = resolve(options.projectDir, options.outDir ?? '.supacloud-lite/generated')
  const schemaFile = defaultZModelCandidates(options.projectDir, options.schemaPath).find((candidate) =>
    existsSync(candidate)
  )
  if (!schemaFile) {
    return { synced: false, reason: 'no_zmodel', outDir, files: [] }
  }

  const compiler = await loadCompilerModule()
  if (!compiler) {
    options.log?.('[dev] @supacloud/compiler is unavailable; skipping ZModel catalog codegen')
    return { synced: false, reason: 'compiler_unavailable', outDir, files: [] }
  }

  const source = await readFile(schemaFile, 'utf8')
  const relSchemaPath = relative(options.projectDir, schemaFile).replaceAll('\\', '/')
  const catalog = await compiler.compileDataCatalog({
    source,
    schemaPath: relSchemaPath,
    restExecution: 'lite',
    emitRestTypes: typeof compiler.generateRestTypesFromCatalog === 'function',
    emitGraphqlSdl: typeof compiler.generateGraphqlSdlFromCatalog === 'function',
    emitGrants: typeof compiler.emitCatalogGrants === 'function',
  })

  await mkdir(outDir, { recursive: true })
  const written: string[] = []
  const writeArtifact = async (fileName: string, content: string) => {
    const target = join(outDir, fileName)
    await writeFile(target, content, 'utf8')
    written.push(target)
  }

  await writeArtifact('data-catalog.json', `${JSON.stringify(catalog, null, 2)}\n`)
  if (compiler.generateRestTypesFromCatalog) {
    await writeArtifact('rest-types.ts', compiler.generateRestTypesFromCatalog(catalog))
  }
  let modelsSchemaCode: string | undefined
  let typedCommandTxCode: string | undefined
  if (compiler.generateModelSchemasFromCatalog) {
    modelsSchemaCode = compiler.generateModelSchemasFromCatalog(catalog)
    await writeArtifact('models.schema.ts', modelsSchemaCode)
  }
  if (compiler.generateTypedCommandTxFromCatalog) {
    typedCommandTxCode = compiler.generateTypedCommandTxFromCatalog(catalog)
    await writeArtifact('tx.ts', typedCommandTxCode)
  }
  const appGeneratedDir = options.appGeneratedDir
    ? resolve(options.projectDir, options.appGeneratedDir)
    : options.outDir === undefined &&
        (existsSync(join(options.projectDir, 'generated', 'models.schema.ts')) ||
          existsSync(join(options.projectDir, 'generated', 'tx.ts')))
      ? resolve(options.projectDir, 'generated')
      : undefined
  if (appGeneratedDir && appGeneratedDir !== outDir && (modelsSchemaCode !== undefined || typedCommandTxCode !== undefined)) {
    await mkdir(appGeneratedDir, { recursive: true })
    if (modelsSchemaCode !== undefined) {
      const target = join(appGeneratedDir, 'models.schema.ts')
      await writeFile(target, modelsSchemaCode, 'utf8')
      written.push(target)
    }
    if (typedCommandTxCode !== undefined) {
      const target = join(appGeneratedDir, 'tx.ts')
      await writeFile(target, typedCommandTxCode, 'utf8')
      written.push(target)
    }
  }
  if (compiler.generateGraphqlSdlFromCatalog) {
    await writeArtifact(
      'catalog.graphql',
      compiler.generateGraphqlSdlFromCatalog(catalog, { role: 'authenticated' }),
    )
  }
  if (compiler.emitCatalogGrants) {
    const grants = await compiler.emitCatalogGrants(source, { role: 'authenticated' })
    await writeArtifact('grants.sql', grants.sql)
  }

  const modelCount = Array.isArray(catalog.models) ? catalog.models.length : 0
  options.log?.(
    `[dev] synced ZModel catalog (${modelCount} models) -> ${written.length} file(s)`,
  )
  const candidatesDir = join(options.projectDir, 'db', 'migration-candidates')
  if (existsSync(candidatesDir)) {
    const candidateFiles = readdirSync(candidatesDir).filter((f) => f.endsWith('.sql'))
    if (candidateFiles.length > 0) {
      options.log?.(
        `[dev] detected ${candidateFiles.length} migration candidate(s) in db/migration-candidates; run "supacloud app schema-diff --write" to emit a timestamped migration from your ZModel diff`,
      )
    }
  }
  return {
    synced: true,
    outDir,
    files: written,
    modelCount,
  }
}

export async function runAppCompileSync(options: {
  projectDir: string
  schemaPath?: string
  log?: (message: string) => void
}): Promise<AppCompileSyncResult> {
  const srcDir = join(options.projectDir, 'src')
  const configFile = join(options.projectDir, 'supacloud.config.ts')
  if (!existsSync(srcDir) || !existsSync(configFile)) {
    return { compiled: false, errorCount: 0, written: [], reason: 'no_project' }
  }
  const compiler = await loadCompilerModule()
  if (
    !compiler
    || typeof compiler.loadSupacloudConfig !== 'function'
    || typeof compiler.compileOptionsFromConfig !== 'function'
    || typeof compiler.compileProject !== 'function'
  ) {
    return { compiled: false, errorCount: 0, written: [], reason: 'compiler_unavailable' }
  }

  const config = await compiler.loadSupacloudConfig(options.projectDir)
  const compileOpts = compiler.compileOptionsFromConfig(config, options.projectDir, {
    generateClient: true,
    generateFeatureManifest: true,
    ...(options.schemaPath ? { zmodel: options.schemaPath } : {}),
  })
  const result = await compiler.compileProject(compileOpts)
  const errors = result.diagnostics.filter((d) => d.severity === 'error')
  const written = Array.isArray(result.writtenFiles) ? result.writtenFiles : []
  if (errors.length > 0) {
    options.log?.(
      `[dev] app compile reported ${errors.length} error(s): ${errors.map((e) => e.message ?? 'unknown').slice(0, 3).join('; ')}`,
    )
  } else {
    options.log?.(`[dev] recompiled app artifacts (${written.length} file(s))`)
  }
  return {
    compiled: true,
    errorCount: errors.length,
    written,
  }
}

export async function syncDatabaseTypes(options: {
  db: Database
  projectDir: string
  outputPath?: string
  log?: (message: string) => void
}): Promise<string> {
  const target = resolve(options.projectDir, options.outputPath ?? '.supacloud-lite/generated/database.types.ts')
  const source = await generateTypes(options.db, 'public')
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, source, 'utf8')
  options.log?.(`[dev] synced database types -> ${relative(options.projectDir, target).replaceAll('\\', '/')}`)
  return target
}

function watchDirectoryTree(
  rootDir: string,
  onChange: (filename: string | null) => void,
  onError?: (error: unknown) => void,
): FSWatcher[] {
  const watchers: FSWatcher[] = []
  if (!existsSync(rootDir)) return watchers
  try {
    watchers.push(watch(rootDir, { recursive: true }, (_event, filename) => {
      onChange(filename ? filename.toString() : null)
    }))
    return watchers
  } catch {
    // Fallback for platforms (e.g. older Linux kernels) that reject recursive fs.watch.
  }
  const addFlat = (dir: string) => {
    try {
      watchers.push(watch(dir, (_event, filename) => {
        onChange(filename ? filename.toString() : null)
      }))
    } catch (error: unknown) {
      onError?.(error)
    }
  }
  addFlat(rootDir)
  try {
    for (const entry of readdirSync(rootDir)) {
      const child = join(rootDir, entry)
      if (statSync(child).isDirectory()) addFlat(child)
    }
  } catch (error: unknown) {
    onError?.(error)
  }
  return watchers
}

export function startDevWatchLoop(options: {
  projectDir: string
  schemaPath?: string
  outDir?: string
  debounceMs?: number
  log?: (message: string) => void
  onSynced?: (result: ZModelSyncResult) => void
  onAppSourceChanged?: (changedFile: string | null) => void | Promise<void>
  onFunctionsChanged?: () => void | Promise<void>
  onMigrationsChanged?: () => void | Promise<void>
  onConfigChanged?: () => void | Promise<void>
  onError?: (error: unknown) => void
}): { close(): void } {
  const candidates = defaultZModelCandidates(options.projectDir, options.schemaPath)
  const targetSchema = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!
  const watchDir = dirname(targetSchema)
  const debounceMs = options.debounceMs ?? 150

  const timers = new Set<ReturnType<typeof setTimeout>>()
  const watchers: FSWatcher[] = []
  let closed = false
  let queue: Promise<void> = Promise.resolve()

  const enqueue = (label: string, task: () => void | Promise<void>) => {
    queue = queue
      .then(() => {
        if (!closed) return task()
      })
      .catch((err: unknown) => {
        options.log?.(`[dev] ${label} error: ${err instanceof Error ? err.message : String(err)}`)
        options.onError?.(err)
      })
  }

  const debounced = (fn: () => void) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    return () => {
      if (closed) return
      if (timer) {
        clearTimeout(timer)
        timers.delete(timer)
      }
      timer = setTimeout(() => {
        if (timer) timers.delete(timer)
        timer = null
        if (!closed) fn()
      }, debounceMs)
      timers.add(timer)
    }
  }

  const triggerSync = debounced(() => {
    enqueue('ZModel sync', async () => {
      const res = await runZModelCatalogSync({
        projectDir: options.projectDir,
        schemaPath: options.schemaPath,
        outDir: options.outDir,
        log: options.log,
      })
      options.onSynced?.(res)
      if (res.synced && options.onAppSourceChanged) {
        await options.onAppSourceChanged(relative(options.projectDir, targetSchema).replaceAll('\\', '/'))
      }
    })
  })

  if (existsSync(watchDir)) {
    try {
      watchers.push(watch(watchDir, (_event, filename) => {
        if (closed) return
        if (filename && !filename.toString().endsWith('.zmodel')) return
        triggerSync()
      }))
    } catch (error: unknown) {
      options.onError?.(error)
    }
  }

  if (options.onAppSourceChanged) {
    const srcDir = join(options.projectDir, 'src')
    const onAppChange = options.onAppSourceChanged
    let lastChangedFile: string | null = null
    const triggerAppReload = debounced(() => enqueue('app recompile', () => onAppChange(lastChangedFile)))
    watchers.push(
      ...watchDirectoryTree(
        srcDir,
        (filename) => {
          const normalized = filename ? filename.replaceAll('\\', '/') : null
          if (normalized) {
            if (!/\.(?:[cm]?ts|tsx|json)$/i.test(normalized)) return
            if (/\.(?:test|spec)\.(?:[cm]?ts|tsx)$/i.test(normalized)) return
          }
          lastChangedFile = normalized
          triggerAppReload()
        },
        options.onError,
      ),
    )
  }

  if (options.onFunctionsChanged) {
    const fnDir = join(options.projectDir, 'supabase', 'functions')
    const onFnChange = options.onFunctionsChanged
    const triggerFnReload = debounced(() => enqueue('function reload', onFnChange))
    watchers.push(...watchDirectoryTree(fnDir, () => triggerFnReload(), options.onError))
  }

  if (options.onMigrationsChanged) {
    const migrationsDir = join(options.projectDir, 'supabase', 'migrations')
    const onMigChange = options.onMigrationsChanged
    const triggerMigReload = debounced(() => enqueue('migration sync', onMigChange))
    if (existsSync(migrationsDir)) {
      try {
        watchers.push(watch(migrationsDir, (_event, filename) => {
          if (closed) return
          if (filename && !filename.toString().endsWith('.sql')) return
          triggerMigReload()
        }))
      } catch (error: unknown) {
        options.onError?.(error)
      }
    }
  }

  if (options.onConfigChanged) {
    const supabaseDir = join(options.projectDir, 'supabase')
    const onCfgChange = options.onConfigChanged
    const triggerCfgReload = debounced(() => enqueue('config reload', onCfgChange))
    if (existsSync(supabaseDir)) {
      try {
        watchers.push(watch(supabaseDir, (_event, filename) => {
          if (closed) return
          if (filename && filename.toString() !== 'config.toml') return
          triggerCfgReload()
        }))
      } catch (error: unknown) {
        options.onError?.(error)
      }
    }
  }

  return {
    close() {
      closed = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const watcher of watchers) {
        try {
          watcher.close()
        } catch {
          // ignore
        }
      }
      watchers.length = 0
    },
  }
}
