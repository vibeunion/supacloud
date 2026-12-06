import { existsSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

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
  emitCatalogGrants?(source: string, options?: { role?: 'anon' | 'authenticated' | 'service_role'; forceRls?: boolean }): Promise<{ sql: string }>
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
  const workspaceCompilerUrl = new URL('../../compiler/src/index.ts', import.meta.url)
  if (existsSync(workspaceCompilerUrl)) {
    try {
      return (await import(workspaceCompilerUrl.href)) as CompilerCatalogModule
    } catch {
      // Fall back to package resolution below.
    }
  }
  try {
    const compilerSpecifier = '@supacloud/compiler'
    return (await import(compilerSpecifier)) as CompilerCatalogModule
  } catch {
    return null
  }
}

export async function runZModelCatalogSync(options: {
  projectDir: string
  schemaPath?: string
  outDir?: string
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
  return {
    synced: true,
    outDir,
    files: written,
    modelCount,
  }
}

export function startDevWatchLoop(options: {
  projectDir: string
  schemaPath?: string
  outDir?: string
  debounceMs?: number
  log?: (message: string) => void
  onSynced?: (result: ZModelSyncResult) => void
  onError?: (error: unknown) => void
}): { close(): void } {
  const candidates = defaultZModelCandidates(options.projectDir, options.schemaPath)
  const targetSchema = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!
  const watchDir = dirname(targetSchema)
  const debounceMs = options.debounceMs ?? 150

  let timer: ReturnType<typeof setTimeout> | null = null
  let watcher: FSWatcher | null = null
  let closed = false

  const triggerSync = () => {
    if (closed) return
    void runZModelCatalogSync({
      projectDir: options.projectDir,
      schemaPath: options.schemaPath,
      outDir: options.outDir,
      log: options.log,
    })
      .then((res) => options.onSynced?.(res))
      .catch((err: unknown) => {
        options.log?.(`[dev] ZModel sync error: ${err instanceof Error ? err.message : String(err)}`)
        options.onError?.(err)
      })
  }

  if (existsSync(watchDir)) {
    try {
      watcher = watch(watchDir, (_event, filename) => {
        if (closed) return
        if (filename && !filename.toString().endsWith('.zmodel')) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(triggerSync, debounceMs)
      })
    } catch (error: unknown) {
      options.onError?.(error)
    }
  }

  return {
    close() {
      closed = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      watcher?.close()
      watcher = null
    },
  }
}
