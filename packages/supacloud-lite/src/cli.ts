#!/usr/bin/env bun
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import packageJson from '../package.json' with { type: 'json' }
import { generateTypes, inspectDb } from './runtime/index.js'
import { isNetworkExposed } from './runtime/security.js'
import type { S3EndpointOptions } from './runtime/storage/s3.js'
import { computeDbDiff, createTemporaryNativeEngine, pullSchema } from './runtime/node/db-diff.js'
import { checkDatabaseModules, formatDatabaseModuleCheck, loadDatabaseModules } from './runtime/node/db-check.js'
import { assertDataDirUnlocked } from './runtime/db/data-dir-lock.js'
import { createNativeEngine } from './runtime/node/native/engine.js'
import { inspectPostgresExtensions } from './runtime/node/native/extensions.js'
import { inspectPowerSyncReadiness, liteCapabilities } from './runtime/node/native/readiness.js'
import { productionReadiness } from './runtime/node/production-readiness.js'
import { createPgliteEngine } from './runtime/db/pglite-engine.js'
import { inspectGraphql } from './runtime/graphql.js'
import { loadProjectConfig } from './runtime/node/load-config.js'
import { runtimeMode } from './runtime/functions/profile.js'
import { loadSupabaseProject } from './runtime/node/project.js'
import {
  createProjectBackend,
  loadProjectBindings,
  reloadProjectFunctions,
  assertResetPathsSafe,
  ensureProjectSecrets,
  mintProjectKeys,
  resolveStorageBackend,
  resolveProjectPaths,
  resolveNativeReplicationOptions,
  resolveS3EndpointOptions,
  startProjectServer,
  type ProjectRuntimeOptions,
} from './project-runtime.js'
import { createSnapshot, restoreSnapshot } from './snapshot.js'
import { runAppCompileSync, runZModelCatalogSync, startDevWatchLoop, syncDatabaseTypes } from './dev-watch.js'
import { AppHostOrchestrator, loadAppHostManifest } from './apphost.js'
import { migratePgliteDataDir } from './runtime/db/pglite-migration.js'
import { waitForShutdown } from './shutdown.js'
import { createDevAuthTokens, createLocalAuthUser } from './auth-cli.js'
import { tryControlRpc } from './control-rpc.js'
import { buildVersionMatrix } from './compat-matrix.js'
import { formatImportReport, runSupabaseImport } from './import-lab.js'
import {
  buildLiteAgentHandoff,
  evaluateRlsCompletion,
  liteProjectUrl,
  serializeLiteAgentHandoff,
  type RlsCompletion,
} from './agent-contract.js'

interface CliOptions extends ProjectRuntimeOptions {
  command: string
  positionals: string[]
  output?: string
  diffFile?: string
  baseline?: boolean
  /** db check: database module manifest path (default supabase/db/modules.ts). */
  moduleFile?: string
  serviceRole: boolean
  force: boolean
  json: boolean
  studio?: boolean
  apphost?: boolean
  apphostFile?: string
  typesOutput?: string
  devUsers?: string[]
  production: boolean
  externalAuthProxyIssuer?: string
  email?: string
  passwordStdin?: boolean
  emailConfirm?: boolean
  sourceDir?: string
  reportPath?: string
  /** --s3-endpoint：启用入站 S3 兼容端点；未给密钥时按进程生成一次性凭据。 */
  s3EndpointRequested?: boolean
  s3EndpointAccessKeyId?: string
  s3EndpointSecretAccessKeyStdin?: boolean
  s3EndpointRegion?: string
  s3EndpointBuckets?: string[]
}

function parseArgs(argv: string[]): CliOptions {
  const args = [...argv]
  const command = args[0] && !args[0]!.startsWith('-') ? args.shift()! : 'start'
  const options: CliOptions = {
    command,
    positionals: [],
    projectDir: process.cwd(),
    host: process.env.SUPACLOUD_LITE_HOST ?? '127.0.0.1',
    port: process.env.SUPACLOUD_LITE_PORT || process.env.PORT
      ? Number.parseInt(process.env.SUPACLOUD_LITE_PORT ?? process.env.PORT!, 10)
      : 54321,
    serviceRole: false,
    force: false,
    json: false,
    production: false,
  }

  for (let index: number = 0; index < args.length; index++) {
    const rawArgument = args[index]!
    const argument = rawArgument.startsWith('--')
      ? `--${rawArgument.slice(2).replaceAll('_', '-')}`
      : rawArgument
    const next = () => {
      const value = args[++index]
      if (!value) throw new Error(`missing value for ${argument}`)
      return value
    }
    if (argument === '--port' || argument === '-p') options.port = Number.parseInt(next(), 10)
    else if (argument === '--host') options.host = next()
    else if (argument === '--api-url') options.apiUrl = next()
    else if (argument === '--site-url') options.siteUrl = next()
    else if (argument === '--project-dir' || argument === '--dir') options.projectDir = resolve(next())
    else if (argument === '--state-dir') options.stateDir = resolve(next())
    else if (argument === '--data-dir') options.dataDir = resolve(next())
    else if (argument === '--storage-dir') options.storageDir = resolve(next())
    else if (argument === '--storage-backend') options.storageBackend = next() as ProjectRuntimeOptions['storageBackend']
    else if (argument === '--s3-prefix') options.s3 = { ...options.s3, prefix: next() }
    else if (argument === '--s3-endpoint') options.s3EndpointRequested = true
    else if (argument === '--s3-endpoint-access-key-id') options.s3EndpointAccessKeyId = next()
    else if (argument === '--s3-endpoint-secret-access-key-stdin') options.s3EndpointSecretAccessKeyStdin = true
    else if (argument === '--s3-endpoint-region') options.s3EndpointRegion = next()
    else if (argument === '--s3-endpoint-buckets') options.s3EndpointBuckets = commaSeparated(next())
    else if (argument === '--engine') options.engine = next() as ProjectRuntimeOptions['engine']
    else if (argument === '--runtime-mode') options.runtimeMode = runtimeMode(next())
    else if (argument === '--postgres-dir') options.postgresDir = resolve(next())
    else if (argument === '--identity-module') options.identityModule = resolve(next())
    else if (argument === '--external-auth-proxy-issuer') options.externalAuthProxyIssuer = next()
    else if (argument === '--external-auth-proxy-redirect-origin') options.externalAuthProxyRedirectOrigins = commaSeparated(next())
    else if (argument === '--replication-profile') {
      options.replicationProfile = next() as ProjectRuntimeOptions['replicationProfile']
    }
    else if (argument === '--replication-host') options.replicationHost = next()
    else if (argument === '--replication-port') options.replicationPort = Number.parseInt(next(), 10)
    else if (argument === '--replication-allow-cidrs') options.replicationAllowCidrs = commaSeparated(next())
    else if (argument === '--powersync-tables') options.powersyncPublicationTables = commaSeparated(next())
    else if (argument === '--replication-tls-cert') options.replicationTlsCertFile = resolve(next())
    else if (argument === '--replication-tls-key') options.replicationTlsKeyFile = resolve(next())
    else if (argument === '--memory') options.memory = true
    else if (argument === '--output' || argument === '-o') options.output = resolve(next())
    else if (argument === '--file' || argument === '-f') options.diffFile = next()
    else if (argument === '--baseline') options.baseline = true
    else if (argument === '--module-file') options.moduleFile = resolve(next())
    else if (argument === '--service-role') options.serviceRole = true
    else if (argument === '--force') options.force = true
    else if (argument === '--json') options.json = true
    else if (argument === '--studio') options.studio = true
    else if (argument === '--apphost') {
      options.apphost = true
      const nextArg = args[index + 1]
      if (nextArg && !nextArg.startsWith('-')) {
        options.apphostFile = resolve(nextArg)
        index += 1
      }
    }
    else if (argument === '--types-output') options.typesOutput = resolve(next())
    else if (argument === '--users') options.devUsers = commaSeparated(next())
    else if (argument === '--production') options.production = true
    else if (argument === '--email') options.email = next()
    else if (argument === '--password-stdin') options.passwordStdin = true
    else if (argument === '--email-confirm') options.emailConfirm = true
    else if (argument === '--from') options.sourceDir = resolve(next())
    else if (argument === '--report') options.reportPath = resolve(next())
    else if (argument.startsWith('--password')) {
      throw new Error('password arguments are not supported; use --password-stdin')
    }
    else if (argument === '--version') {
      console.log(packageJson.version)
      process.exit(0)
    }
    else if (argument === '--help' || argument === '-h') {
      printHelp()
      process.exit(0)
    } else if (!argument.startsWith('-')) options.positionals.push(argument)
    else throw new Error(`unknown option: ${argument}`)
  }
  return options
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.command !== 'auth' && (options.email !== undefined || options.passwordStdin || options.emailConfirm)) {
    throw new Error('--email, --password-stdin and --email-confirm are only supported by auth create-user')
  }
  if (options.command !== 'auth' && options.devUsers !== undefined) {
    throw new Error('--users is only supported by auth dev-tokens')
  }
  if (options.sourceDir && options.command !== 'import') throw new Error('--from is only valid with import')
  if (options.reportPath && options.command !== 'import') throw new Error('--report is only valid with import')
  const paths = resolveProjectPaths(options)
  if (s3EndpointRequested(options) && options.command !== 'start' && options.command !== 'dev' && options.command !== 'doctor') {
    throw new Error('--s3-endpoint options only apply to "start", "dev" and "doctor"')
  }
  const resolvedS3Endpoint = await resolveCliS3Endpoint(options)
  if (resolvedS3Endpoint.s3Endpoint) options.s3Endpoint = resolvedS3Endpoint.s3Endpoint

  if (options.command === 'compat') {
    const matrix = await buildVersionMatrix({ supabaseJsExercised: false })
    await writeStandardOutput(options.json ? `${JSON.stringify({ deployed: false, version_matrix: matrix }, null, 2)}\n` : formatCompat(matrix))
    return
  }

  if (options.command === 'import') {
    if (!options.sourceDir) throw new Error('import requires --from <supabase-project-directory>')
    const report = await runSupabaseImport({ ...options, projectDir: paths.projectDir, sourceDir: options.sourceDir })
    const output = options.json ? `${JSON.stringify(report, null, 2)}\n` : formatImportReport(report)
    await writeStandardOutput(output)
    if (options.reportPath) {
      await mkdir(dirname(options.reportPath), { recursive: true })
      await writeFile(options.reportPath, output)
    }
    if (report.exit_code !== 0) process.exitCode = report.exit_code
    return
  }

  if (options.command === 'auth') {
    if (options.positionals.length === 1 && options.positionals[0] === 'create-user') {
      const user = await createLocalAuthUser(options)
      await writeStandardOutput(options.json
        ? `${JSON.stringify(user, null, 2)}\n`
        : `Created Auth user ${user.id} (${user.email}); email confirmed: ${user.email_confirmed ? 'yes' : 'no'}\n`)
      return
    }
    if (options.positionals.length === 1 && options.positionals[0] === 'dev-tokens') {
      const tokens = await createDevAuthTokens({ ...options, users: options.devUsers })
      if (options.json) {
        await writeStandardOutput(`${JSON.stringify(tokens, null, 2)}\n`)
      } else {
        const lines = [
          `Development Auth tokens (${tokens.url}):`,
          `  anon_token: ${tokens.anon_token}`,
          ...tokens.users.map((u) => `  ${u.label} (${u.email}): ${u.access_token}`),
        ]
        await writeStandardOutput(`${lines.join('\n')}\n`)
      }
      return
    }
    throw new Error('usage: auth create-user --email <email> --password-stdin [--email-confirm] [--json] | auth dev-tokens [--users userA,userB,admin] [--json]')
  }

  if (options.command === 'version' || options.command === '--version') {
    await writeStandardOutput(`${packageJson.version}\n`)
    return
  }

  if (options.command === 'handoff' || (options.command === 'keys' && options.json)) {
    if (options.serviceRole) {
      throw new Error(`${options.command} JSON is the agent handoff and cannot print the service_role key`)
    }
    await writeAgentHandoff(options, paths)
    return
  }

  if (options.command === 'complete') {
    if (options.serviceRole) throw new Error('complete cannot print the service_role key')
    await runCompleteCommand(options)
    return
  }

  if (options.command === 'keys') {
    const secrets = await ensureProjectSecrets(paths)
    const keys = await mintProjectKeys(secrets.jwtSecret)
    const privilegedKey = options.serviceRole
      ? `\nservice_role key:\n${keys.serviceRoleKey}`
      : '\nThe privileged key is operator-only. Do not pass it to an agent or model context.'
    await writeStandardOutput(`anon key:\n${keys.anonKey}\n${privilegedKey}\n`)
    return
  }

  if (options.command === 'db') {
    await runDbCommand(options)
    return
  }

  if (options.command === 'snapshot') {
    await runSnapshotCommand(options)
    return
  }

  if (options.command === 'upgrade') {
    await runUpgradeCommand(options)
    return
  }

  if (options.command === 'gen') {
    if (options.positionals[0] && options.positionals[0] !== 'types' && options.positionals[0] !== 'typescript') {
      throw new Error(`unknown gen subcommand: ${options.positionals[0]}`)
    }
    const writeOrPrintTypes = async (source: string) => {
      if (options.output) {
        await mkdir(dirname(options.output), { recursive: true })
        await writeFile(options.output, source)
        await writeStandardOutput(`Wrote ${options.output}\n`)
      } else await writeStandardOutput(source)
    }
    if (!options.memory) {
      const rpc = await tryControlRpc<{ source: string }>(paths, 'gen_types')
      if (rpc.routed) {
        await writeOrPrintTypes(rpc.data.source)
        return
      }
    }
    const project = await createProjectBackend({
      ...options,
      applyMigrations: false,
      includeFunctions: false,
      includeWebhooks: false,
      includeIdentity: false,
      graphql: { enabled: false },
      startRuntimeServices: false,
      log: quietLog,
    })
    try {
      const source = await generateTypes(project.backend.db, 'public')
      await writeOrPrintTypes(source)
    } finally {
      await project.backend.close()
    }
    return
  }

  if (options.command === 'inspect') {
    if (!options.memory) {
      const rpc = await tryControlRpc<{ tables: Awaited<ReturnType<typeof inspectDb>> }>(paths, 'inspect')
      if (rpc.routed) {
        await printInspection(rpc.data.tables)
        return
      }
    }
    const project = await createProjectBackend({
      ...options,
      applyMigrations: false,
      includeFunctions: false,
      includeWebhooks: false,
      includeIdentity: false,
      graphql: { enabled: false },
      startRuntimeServices: false,
      log: quietLog,
    })
    try {
      await printInspection(await inspectDb(project.backend.db, 'public'))
    } finally {
      await project.backend.close()
    }
    return
  }

  if (options.command === 'doctor') {
    const config = loadProjectConfig(paths.projectDir, process.env, options.runtimeMode)
    const replication = resolveNativeReplicationOptions(options, paths.databaseEngine)
    const report = liteCapabilities(paths.databaseEngine, replication?.profile, config.auth.enabled !== false)
    report.runtime_mode = config.lite.runtimeMode
    if (options.identityModule ?? config.lite.identityModule) {
      report.identity = {
        mode: 'external',
        verification: 'unverified',
        local_auth: {
          status: 'disabled',
          reason: 'EXTERNAL_IDENTITY_CONFIGURED',
          verification: 'configuration-only',
        },
      }
    }
    if (paths.dataDir && existsSync(join(paths.dataDir, 'PG_VERSION'))) {
      const engine = paths.databaseEngine === 'native'
        ? await createNativeEngine({ dataDir: paths.dataDir, installDir: options.postgresDir, log: quietLog, replication })
        : await createPgliteEngine(paths.dataDir)
      try {
        report.graphql = await inspectGraphql()
        report.postgres_extensions = {
          engine: paths.databaseEngine,
          ...(await inspectPostgresExtensions(
            engine,
            paths.databaseEngine === 'native' ? 'native-postgresql' : 'pglite-bundled',
          )),
        }
        if (replication) report.powersync_readiness = await inspectPowerSyncReadiness(engine, replication)
      } finally {
        await engine.close()
      }
    } else if (replication) {
      throw new Error('PowerSync readiness requires an initialized native database; run migrate first')
    }
    report.s3_endpoint = describeS3Endpoint(options, resolvedS3Endpoint)
    if (config.lite.graphql.enabled === false) report.graphql = { status: 'disabled', extension: 'postrust-hasura', dialect: 'postrust-hasura', reason: 'GRAPHQL_DISABLED' }
    if (options.production) {
      report.production_readiness = productionReadiness({
        engine: paths.databaseEngine,
        runtimeMode: config.lite.runtimeMode,
        storageBackend: resolveStorageBackend(options.storageBackend),
        identityMode: (options.identityModule ?? config.lite.identityModule) ? 'external' : 'local',
        host: options.host ?? '127.0.0.1',
        projectDir: paths.projectDir,
        stateDir: paths.stateDir,
        storageDir: paths.storageDir,
        dataDir: paths.dataDir,
        apiUrl: options.apiUrl ?? process.env.SUPACLOUD_LITE_API_URL,
        siteUrl: options.siteUrl ?? process.env.SUPACLOUD_LITE_SITE_URL,
        externalAuthProxyIssuer: options.externalAuthProxyIssuer,
        latestSnapshotAt: latestSnapshotTimestamp(paths.stateDir),
      })
    }
    if (options.json) await writeStandardOutput(`${JSON.stringify(report, null, 2)}\n`)
    else await printDoctor(report)
    if (config.lite.graphql.enabled === true && report.graphql.status !== 'supported') process.exitCode = 1
    if (report.powersync_readiness?.ready === false) process.exitCode = 1
    if (report.production_readiness?.ready === false) process.exitCode = 1
    return
  }

  if (options.command === 'migrate' || options.command === 'status') {
    const printMigrationResult = async (
      applied: { version: string; name: string | null }[],
      bindingAttestation: unknown,
    ) => {
      if (options.json) {
        await writeStandardOutput(`${JSON.stringify({
          schema: 'supacloud.lite-migrations.v1', command: options.command,
          applied, binding_attestation: bindingAttestation ?? null,
        }, null, 2)}\n`)
        return
      }
      const output = options.command === 'migrate'
        ? `${applied.length} migration(s) applied.`
        : applied.length === 0
          ? 'no migrations applied'
          : applied.map((migration) => `${migration.version}  ${migration.name ?? ''}`).join('\n')
      await writeStandardOutput(`${output}\n`)
    }
    if (!options.memory) {
      const rpc = await tryControlRpc<{
        applied: { version: string; name: string | null }[]
        binding_attestation?: unknown
      }>(paths, options.command === 'migrate' ? 'migrate' : 'status')
      if (rpc.routed) {
        await printMigrationResult(rpc.data.applied, rpc.data.binding_attestation)
        return
      }
    }
    const project = await createProjectBackend({
      ...options,
      applyMigrations: options.command === 'migrate',
      includeFunctions: false,
      includeWebhooks: false,
      includeSeed: options.command === 'migrate',
      includeIdentity: false,
      graphql: { enabled: false },
      startRuntimeServices: false,
      log: quietLog,
    })
    try {
      const applied = await project.backend.db.listAppliedMigrations()
      await printMigrationResult(applied, project.bindingAttestation)
    } finally {
      await project.backend.close()
    }
    return
  }

  if (options.command !== 'start' && options.command !== 'dev') throw new Error(`unknown command: ${options.command}`)
  if (options.json && options.serviceRole) throw new Error(`${options.command} --json cannot print the service_role key`)

  const log = options.json
    ? (message: string) => { process.stderr.write(`  ${message}\n`) }
    : (message: string) => { console.log(`  ${message}`) }
  const project = await startProjectServer({ ...options, log })
  let appHost: AppHostOrchestrator | null = null
  if (options.apphost || options.apphostFile) {
    const manifest = await loadAppHostManifest(paths.projectDir, options.apphostFile)
    if (manifest && manifest.services.length > 0) {
      appHost = new AppHostOrchestrator({
        manifest,
        projectDir: paths.projectDir,
        apiUrl: project.url,
        anonKey: project.backend.anonKey,
        ...(project.modelBridgeToken ? { modelBridgeToken: project.modelBridgeToken } : {}),
      })
      project.backend.setAppHost(appHost)
      appHost.startAll()
      log(`[apphost] started ${manifest.services.length} local service(s)`)
    }
  }
  let watchHandle: { close(): void } | null = null
  if (options.command === 'dev') {
    await runZModelCatalogSync({ projectDir: paths.projectDir, log })
    if (options.typesOutput || existsSync(join(paths.projectDir, 'supabase', 'migrations'))) {
      await syncDatabaseTypes({
        db: project.backend.db,
        projectDir: paths.projectDir,
        outputPath: options.typesOutput,
        log,
      })
    }
    const reloadFunctionsAndLog = async () => {
      const names = await reloadProjectFunctions(project)
      log(`[dev] reloaded edge functions (${names.length ? names.join(', ') : 'none'})`)
    }
    watchHandle = startDevWatchLoop({
      projectDir: paths.projectDir,
      log,
      onFunctionsChanged: reloadFunctionsAndLog,
      onConfigChanged: reloadFunctionsAndLog,
      onAppSourceChanged: async () => {
        const res = await runAppCompileSync({ projectDir: paths.projectDir, log })
        if (res.compiled && res.errorCount === 0 && appHost?.snapshot().some((s) => s.name === 'api')) {
          await appHost.restartService('api')
          log('[dev] recompiled app artifacts and restarted api service')
        }
      },
      onMigrationsChanged: async () => {
        const config = loadProjectConfig(paths.projectDir, process.env, project.config.lite.runtimeMode)
        const bindings = await loadProjectBindings(paths.projectDir, config)
        const loaded = await loadSupabaseProject(paths.projectDir, {
          enabled: config.seed.enabled,
          paths: config.seed.paths,
          bindings,
        })
        const applied = await project.backend.migrate(loaded.migrations, loaded.seedSql)
        project.backend.db.invalidateSchemaCache()
        if (applied.length > 0) {
          log(`[dev] applied ${applied.length} migration(s): ${applied.join(', ')}`)
        }
        await syncDatabaseTypes({
          db: project.backend.db,
          projectDir: paths.projectDir,
          outputPath: options.typesOutput,
          log,
        })
        const moduleFile = options.moduleFile ?? join(paths.projectDir, 'supabase', 'db', 'modules.ts')
        if (existsSync(moduleFile)) {
          try {
            const check = await checkDatabaseModules({ moduleFile, executor: checkExecutor(project) })
            if (!check.ok) {
              log(`[dev] soft db-check warning:\n${formatDatabaseModuleCheck(check).trimEnd()}`)
            }
          } catch (err) {
            log(`[dev] soft db-check warning: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      },
    })
  }
  const shutdown = waitForShutdown(async () => {
    watchHandle?.close()
    await project.close()
  })
  if (options.json) {
    if (resolvedS3Endpoint.generatedSecret) {
      await writeStandardError(
        'Generated S3 secret access key (shown once, this process only, not part of the agent handoff):\n' +
        `${resolvedS3Endpoint.generatedSecret}\n`,
      )
    }
    await writeStandardOutput(serializeLiteAgentHandoff(buildLiteAgentHandoff({
      url: project.url,
      anonKey: project.backend.anonKey,
      projectDir: paths.projectDir,
      moduleFile: options.moduleFile,
    })))
  } else await writeStandardOutput(`
  SupaCloud Lite running${options.command === 'dev' ? ' (dev watch)' : ''}${options.studio ? ' · Studio enabled' : ''}

          API URL: ${project.url}
     Local Studio: ${isNetworkExposed(options.host) ? 'disabled on network-exposed host' : `${project.url}/_supacloud/studio`}
  Trace Waterfall: ${project.url}/_supacloud/traces/ui
           Engine: ${formatDatabaseEngine(project.databaseEngine, paths.dataDir)}
          Storage: ${formatStorage(project.storageBackend, paths.storageDir)}
       Migrations: ${project.migrationCount} file(s)
        Functions: ${project.functionNames.length ? project.functionNames.join(', ') : 'none'}
          Webhooks: ${project.webhookCount}
       Email inbox: ${project.backend.inbox ? `${project.url}/inbox` : 'disabled on network-exposed host'}
      S3 endpoint: ${options.s3Endpoint
        ? `${project.url}/storage/v1/s3 (region ${options.s3Endpoint.region ?? 'us-east-1'}, ` +
          `access key ${options.s3Endpoint.accessKeyId}, ` +
          `${options.s3Endpoint.bucketScope?.length ? `buckets ${options.s3Endpoint.bucketScope.join(',')}` : 'all buckets'})`
        : 'disabled (pass --s3-endpoint to expose S3-compatible clients)'}

  Run "supacloud-lite keys" for the anon key.
  Run "supacloud-lite handoff" or "supacloud-lite start --json" for the agent handoff.
  That JSON contains only the project URL, the anon key, and the next commands.
  The privileged key is operator-only. Do not pass it to an agent or model context.
${resolvedS3Endpoint.generatedSecret
    ? `
  Generated S3 secret access key (shown once, this process only):
    ${resolvedS3Endpoint.generatedSecret}
  Pass --s3-endpoint-access-key-id/--s3-endpoint-secret-access-key-stdin to pin credentials.
`
    : ''}\n`)

  await shutdown
  process.exitCode = 0
}

async function writeAgentHandoff(options: CliOptions, paths: ReturnType<typeof resolveProjectPaths>): Promise<void> {
  const secrets = await ensureProjectSecrets(paths)
  const { anonKey } = await mintProjectKeys(secrets.jwtSecret)
  const handoff = buildLiteAgentHandoff({
    url: liteProjectUrl({
      apiUrl: options.apiUrl ?? process.env.SUPACLOUD_LITE_API_URL,
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 54321,
    }),
    anonKey,
    projectDir: paths.projectDir,
    moduleFile: options.moduleFile,
  })
  await writeStandardOutput(serializeLiteAgentHandoff(handoff))
}

function checkExecutor(project: Awaited<ReturnType<typeof createProjectBackend>>) {
  return {
    query: async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> =>
      (await project.backend.db.query<T>(sql, params)).rows,
  }
}

function openCheckBackend(options: CliOptions) {
  return createProjectBackend({
    ...options,
    applyMigrations: false,
    includeFunctions: false,
    includeWebhooks: false,
    includeIdentity: false,
    graphql: { enabled: false },
    startRuntimeServices: false,
    log: quietLog,
  })
}

async function writeCompletion(completion: RlsCompletion, json: boolean): Promise<void> {
  if (!completion.done) process.exitCode = 1
  if (json) {
    await writeStandardOutput(`${JSON.stringify(completion)}\n`)
    return
  }
  const status = completion.done ? 'done' : 'not done'
  await writeStandardOutput(
    `RLS completion: ${status} (${completion.rls_checks})\n${completion.reason ? `${completion.reason}\n` : ''}`,
  )
}

async function runCompleteCommand(options: CliOptions): Promise<void> {
  const paths = resolveProjectPaths(options)
  const moduleFile = options.moduleFile ?? join(paths.projectDir, 'supabase', 'db', 'modules.ts')
  if (!options.memory) {
    const rpc = await tryControlRpc<{ completion: RlsCompletion }>(paths, 'complete', { moduleFile })
    if (rpc.routed) {
      await writeCompletion(rpc.data.completion, options.json)
      return
    }
  }
  let ownedTableCount = 0
  try {
    const modules = await loadDatabaseModules(moduleFile)
    ownedTableCount = modules.reduce((count, module) => count + module.tables.length, 0)
  } catch (error) {
    await writeCompletion({
      ...evaluateRlsCompletion({ executed: false, ok: false, ownedTableCount: 0, rlsDisabled: [] }),
      reason: error instanceof Error ? error.message : 'RLS reconcile did not run',
    }, options.json)
    return
  }

  let project: Awaited<ReturnType<typeof openCheckBackend>> | undefined
  try {
    project = await openCheckBackend(options)
    const result = await checkDatabaseModules({ moduleFile, executor: checkExecutor(project) })
    const rlsDisabled = result.reports.flatMap((report) =>
      report.reconcile.issues.filter((issue) => issue.code === 'rls-disabled').map((issue) => issue.object))
    await writeCompletion(evaluateRlsCompletion({
      executed: true,
      ok: result.ok,
      ownedTableCount,
      rlsDisabled,
    }), options.json)
  } catch (error) {
    await writeCompletion({
      ...evaluateRlsCompletion({ executed: false, ok: false, ownedTableCount, rlsDisabled: [] }),
      reason: error instanceof Error ? error.message : 'RLS reconcile did not run',
    }, options.json)
  } finally {
    await project?.backend.close()
  }
}

async function runDbCommand(options: CliOptions): Promise<void> {
  const subcommand = options.positionals[0]
  const paths = resolveProjectPaths(options)
  if (subcommand === 'reset') {
    if (resolveStorageBackend(options.storageBackend) === 's3') {
      throw new Error('db reset refuses the s3 storage backend because remote objects cannot be deleted atomically')
    }
    await assertResetPathsSafe(paths)
    if (!options.memory) {
      const rpc = await tryControlRpc<{ appliedCount: number }>(paths, 'db_reset')
      if (rpc.routed) {
        await writeStandardOutput(`reset complete: ${rpc.data.appliedCount} migration(s) applied\n`)
        return
      }
    }
    await assertDataDirUnlocked(paths.dataDir)
    if (paths.dataDir) await rm(paths.dataDir, { recursive: true, force: true })
    await rm(paths.storageDir, { recursive: true, force: true })
    const project = await createProjectBackend({
      ...options,
      includeFunctions: false,
      includeWebhooks: false,
      includeIdentity: false,
      graphql: { enabled: false },
      startRuntimeServices: false,
      log: quietLog,
    })
    try {
      const applied = await project.backend.db.listAppliedMigrations()
      await writeStandardOutput(`reset complete: ${applied.length} migration(s) applied\n`)
    } finally {
      await project.backend.close()
    }
    return
  }

  const projectDir = resolve(options.projectDir ?? process.cwd())
  const config = loadProjectConfig(projectDir, process.env, options.runtimeMode)
  const project = await loadSupabaseProject(projectDir, {
    enabled: false,
    bindings: options.migrationBindings ?? await loadProjectBindings(projectDir, config),
  })
  if (subcommand === 'diff') {
    const liveEngine = paths.databaseEngine === 'native'
      ? await createNativeEngine({
          dataDir: paths.dataDir!,
          installDir: options.postgresDir,
          log: quietLog,
          replication: resolveNativeReplicationOptions(options, paths.databaseEngine),
        })
      : undefined
    const ddl = await computeDbDiff({
      liveDataDir: paths.databaseEngine === 'pglite' ? paths.dataDir : undefined,
      liveEngine,
      migrations: project.migrations,
      makeShadowEngine: paths.databaseEngine === 'native' ? () => createTemporaryNativeEngine(options.postgresDir) : undefined,
      runtimeMode: config.lite.runtimeMode,
    })
    if (ddl.length === 0) {
      await writeStandardError('No schema changes found.\n')
      return
    }
    const source = `${ddl.join('\n\n')}\n`
    if (options.diffFile) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/.test(options.diffFile)) throw new Error('Invalid migration name')
      const stamp = timestamp()
      const output = join(paths.projectDir, 'supabase', 'migrations', `${stamp}_${options.diffFile}.sql`)
      await mkdir(join(paths.projectDir, 'supabase', 'migrations'), { recursive: true })
      await writeFile(output, source, { flag: 'wx' })
      await writeStandardOutput(`Wrote ${output}\n`)
    } else await writeStandardOutput(source)
    return
  }

  if (subcommand === 'pull') {
    const liveEngine = paths.databaseEngine === 'native'
      ? await createNativeEngine({
          dataDir: paths.dataDir!,
          installDir: options.postgresDir,
          log: quietLog,
          replication: resolveNativeReplicationOptions(options, paths.databaseEngine),
        })
      : undefined
    const result = await pullSchema({
      liveDataDir: paths.databaseEngine === 'pglite' ? paths.dataDir : undefined,
      liveEngine,
      migrations: project.migrations,
      makeShadowEngine: paths.databaseEngine === 'native' ? () => createTemporaryNativeEngine(options.postgresDir) : undefined,
      runtimeMode: config.lite.runtimeMode,
      migrationsDir: options.baseline
        ? join(paths.projectDir, 'supabase', 'migrations')
        : join(paths.projectDir, '.supacloud-lite', 'schema-drafts'),
      baseline: options.baseline,
      name: options.positionals[1] ?? 'remote_schema',
    })
    if (!result.path) await writeStandardError('No schema changes to pull.\n')
    else await writeStandardOutput(options.baseline
      ? `Wrote ${result.path} and recorded the existing schema as applied; no DDL was executed.\n`
      : `Wrote review draft ${result.path}. Live database and migration history were not changed. Use db pull --baseline after review.\n`)
    return
  }

  if (subcommand === 'check') {
    const moduleFile = options.moduleFile ?? join(paths.projectDir, 'supabase', 'db', 'modules.ts')
    if (!options.memory) {
      const rpc = await tryControlRpc<{ ok: boolean; formatted: string }>(paths, 'db_check', { moduleFile })
      if (rpc.routed) {
        await writeStandardOutput(rpc.data.formatted)
        if (!rpc.data.ok) throw new Error('db check found error-level issues')
        return
      }
    }
    const project = await openCheckBackend(options)
    try {
      const result = await checkDatabaseModules({ moduleFile, executor: checkExecutor(project) })
      await writeStandardOutput(formatDatabaseModuleCheck(result))
      if (!result.ok) throw new Error('db check found error-level issues')
    } finally {
      await project.backend.close()
    }
    return
  }

  throw new Error(`unknown db subcommand: ${subcommand ?? '(none)'}`)
}

async function runSnapshotCommand(options: CliOptions): Promise<void> {
  const subcommand = options.positionals[0]
  const paths = resolveProjectPaths(options)
  const storageBackend = resolveStorageBackend(options.storageBackend)
  if (options.memory) throw new Error('snapshot does not support --memory because the database is not durable')

  if (subcommand === 'create') {
    await ensureProjectSecrets(paths)
    const output = options.output ?? join(paths.stateDir, 'backups', `snapshot-${timestamp()}.tar.gz`)
    const manifest = await createSnapshot({ paths, packageVersion: packageJson.version, storageBackend, output })
    await writeStandardOutput(`Snapshot created: ${output}\n`)
    if (manifest.storageBackend === 's3') {
      await writeStandardOutput('S3 objects were not copied; the snapshot contains database metadata and secrets only.\n')
    }
    return
  }

  if (subcommand === 'restore') {
    const input = options.positionals[1]
    if (!input) throw new Error('snapshot restore requires a snapshot file')
    const result = await restoreSnapshot({ paths, storageBackend, input, force: options.force, postgresDir: options.postgresDir })
    const rollbackLines = result.rollbackPaths.map((rollbackPath) => `Previous state retained at ${rollbackPath}`)
    const reconnectLine = result.manifest.storageBackend === 's3'
      ? ['Reconnect the original S3 bucket/prefix before starting Lite.']
      : []
    await writeStandardOutput([
      `Snapshot restored from ${resolve(input)}`,
      ...rollbackLines,
      ...reconnectLine,
    ].join('\n') + '\n')
    return
  }

  throw new Error(`unknown snapshot subcommand: ${subcommand ?? '(none)'}`)
}

async function runUpgradeCommand(options: CliOptions): Promise<void> {
  if (options.memory) throw new Error('upgrade does not support --memory because there is no durable database to back up')
  const paths = resolveProjectPaths(options)
  const storageBackend = resolveStorageBackend(options.storageBackend)
  await ensureProjectSecrets(paths)
  const output = options.output ?? join(paths.stateDir, 'backups', `pre-upgrade-${timestamp()}.tar.gz`)
  await createSnapshot({ paths, packageVersion: packageJson.version, storageBackend, output })
  await writeStandardOutput(`Pre-upgrade snapshot: ${output}\n`)

  try {
    if (paths.databaseEngine === 'pglite' && paths.dataDir) {
      const migration = await migratePgliteDataDir({ dataDir: paths.dataDir, stateDir: paths.stateDir })
      if (migration) {
        await writeStandardOutput(
          `Migrated PGlite from PostgreSQL ${migration.fromMajor} to ${migration.toMajor}; ` +
          `previous data directory retained at ${migration.backupDir}\n`
        )
      }
    }
    const project = await createProjectBackend({
      ...options,
      applyMigrations: true,
      includeFunctions: false,
      includeWebhooks: false,
      includeSeed: true,
      includeIdentity: false,
      graphql: { enabled: false },
      startRuntimeServices: false,
      log: quietLog,
    })
    try {
      const applied = await project.backend.db.listAppliedMigrations()
      await writeStandardOutput(
        `Upgrade complete on @supacloud/lite ${packageJson.version}: ${applied.length} migration(s) recorded.\n`
      )
    } finally {
      await project.backend.close()
    }
  } catch (error) {
    throw new Error(
      `upgrade failed; snapshot retained at ${output}. Restore it with ` +
      `"supacloud-lite snapshot restore ${output} --force". ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

function latestSnapshotTimestamp(stateDir: string): number | undefined {
  let newest: number | undefined
  for (const directory of [stateDir, join(stateDir, 'backups')]) {
    if (!existsSync(directory)) continue
    for (const name of readdirSync(directory)) {
      if (!name.endsWith('.tar.gz')) continue
      const modified = statSync(join(directory, name)).mtimeMs
      if (newest === undefined || modified > newest) newest = modified
    }
  }
  return newest
}

async function printInspection(rows: Awaited<ReturnType<typeof inspectDb>>): Promise<void> {
  if (rows.length === 0) {
    await writeStandardOutput('No tables in schema "public".\n')
    return
  }
  const width = Math.max(5, ...rows.map((row) => row.table.length))
  const output = [
    `${'table'.padEnd(width)}  ${'rows'.padStart(10)}  size`,
    ...rows.map((row) => `${row.table.padEnd(width)}  ${String(row.rows).padStart(10)}  ${row.size}`),
  ]
  await writeStandardOutput(`${output.join('\n')}\n`)
}

async function printDoctor(report: ReturnType<typeof liteCapabilities>): Promise<void> {
  const output = Object.entries(report)
    .filter(([, value]) => typeof value !== 'object')
    .map(([name, value]) => `${name}: ${value}`)
  output.push(`graphql: ${report.graphql.status} (${report.graphql.version ?? report.graphql.reason ?? report.graphql.dialect})`)
  output.push(
    `postgres_extensions: ${report.postgres_extensions.status} ` +
      `(${report.postgres_extensions.source}, ${report.postgres_extensions.available.length} available, ` +
      `${report.postgres_extensions.installed.length} installed)`,
  )
  output.push(`identity: ${report.identity.mode} (${report.identity.verification})`)
  output.push(`local_auth: ${report.identity.local_auth.status} (${report.identity.local_auth.reason}, configuration-only)`)
  output.push(
    `control_plane: web_console=${report.control_plane.web_console}, ` +
      `management_api=${report.control_plane.management_api}, ` +
      `supabase_studio=${report.control_plane.supabase_studio}`,
  )
  output.push(`migration_formats: ${report.migrations.formats.join(', ')}`)
  const s3Endpoint = report.s3_endpoint ?? { status: 'disabled' as const, region: 'us-east-1', buckets: [] }
  output.push(
    `s3_endpoint: ${s3Endpoint.status} (${s3Endpoint.region}, ` +
      `${s3Endpoint.buckets.length ? s3Endpoint.buckets.join(',') : 'all buckets'})`,
  )
  if (report.powersync_readiness) {
    output.push(`powersync_ready: ${report.powersync_readiness.ready}`)
    for (const blocker of report.powersync_readiness.blockers) output.push(`blocker: ${blocker}`)
    for (const warning of report.powersync_readiness.warnings) output.push(`warning: ${warning}`)
  }
  if (report.production_readiness) {
    output.push(`production_ready: ${report.production_readiness.ready}`)
    for (const blocker of report.production_readiness.blockers) output.push(`production_blocker: ${blocker}`)
    for (const warning of report.production_readiness.warnings) output.push(`production_warning: ${warning}`)
  }
  await writeStandardOutput(`${output.join('\n')}\n`)
}

async function writeStandardOutput(output: string): Promise<void> {
  await Bun.write(Bun.stdout, output)
}

async function writeStandardError(output: string): Promise<void> {
  await Bun.write(Bun.stderr, output)
}

function timestamp(): string {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
}

function quietLog(): void {}

function commaSeparated(value: string): string[] {
  return value.split(',').map((entry) => entry.trim()).filter(Boolean)
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

async function readSecretLine(option: string): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error(`${option} requires piped or redirected input; terminal input is not accepted`)
  }
  const secret = (await Bun.stdin.text()).split(/\r?\n/)[0]?.trim() ?? ''
  if (!secret) throw new Error(`${option} received an empty secret`)
  return secret
}

/**
 * Resolve the inbound S3-compatible endpoint from flags, falling back to
 * SUPACLOUD_LITE_S3_ENDPOINT_*. `--s3-endpoint` without credentials generates a
 * one-process key pair so `aws s3`, rclone, boto3 and S3 SDKs can connect
 * without provisioning secrets by hand; the secret is printed once at startup.
 */
interface ResolvedCliS3Endpoint {
  s3Endpoint?: S3EndpointOptions
  generatedSecret?: string
  /** 是否显式请求启用（CLI 开关或环境变量），doctor 只用它判断状态，不生成凭据。 */
  requested: boolean
}

function s3EndpointRequested(options: CliOptions): boolean {
  return options.s3EndpointRequested === true
    || options.s3EndpointAccessKeyId !== undefined
    || options.s3EndpointSecretAccessKeyStdin === true
    || options.s3EndpointRegion !== undefined
    || (options.s3EndpointBuckets?.length ?? 0) > 0
    || Boolean(
      process.env.SUPACLOUD_LITE_S3_ENDPOINT_ACCESS_KEY_ID || process.env.SUPACLOUD_LITE_S3_ENDPOINT_SECRET_ACCESS_KEY,
    )
}

/**
 * Resolve the inbound S3-compatible endpoint from flags, falling back to
 * SUPACLOUD_LITE_S3_ENDPOINT_*. `--s3-endpoint` without credentials generates a
 * one-process key pair so `aws s3`, rclone, boto3 and S3 SDKs can connect
 * without provisioning secrets by hand; the secret is printed once at startup.
 *
 * Only `start` may read stdin or mint credentials: `doctor` must stay read-only
 * and never generate a secret that nobody would ever see.
 */
async function resolveCliS3Endpoint(options: CliOptions): Promise<ResolvedCliS3Endpoint> {
  const requested = s3EndpointRequested(options)
  if (!requested) return { s3Endpoint: resolveS3EndpointOptions(), requested }
  const mayProvision = options.command === 'start'
  if (!mayProvision) {
    if (options.s3EndpointSecretAccessKeyStdin) {
      throw new Error('--s3-endpoint-secret-access-key-stdin is only supported by "start"')
    }
    return {
      s3Endpoint: resolveS3EndpointOptions(process.env, {
        accessKeyId: options.s3EndpointAccessKeyId,
        ...endpointOverrides(options),
      }),
      requested,
    }
  }
  let secretAccessKey = options.s3EndpointSecretAccessKeyStdin
    ? await readSecretLine('--s3-endpoint-secret-access-key-stdin')
    : undefined
  let accessKeyId = options.s3EndpointAccessKeyId
  let generatedSecret: string | undefined
  const envConfigured = Boolean(
    process.env.SUPACLOUD_LITE_S3_ENDPOINT_ACCESS_KEY_ID || process.env.SUPACLOUD_LITE_S3_ENDPOINT_SECRET_ACCESS_KEY,
  )
  if (!accessKeyId && !secretAccessKey && !envConfigured) {
    accessKeyId = `lite-${randomHex(6)}`
    secretAccessKey = randomHex(24)
    generatedSecret = secretAccessKey
  }
  return {
    s3Endpoint: resolveS3EndpointOptions(process.env, {
      ...endpointOverrides(options),
      accessKeyId,
      secretAccessKey,
    }),
    generatedSecret,
    requested,
  }
}

function endpointOverrides(options: CliOptions) {
  return { region: options.s3EndpointRegion, bucketScope: options.s3EndpointBuckets }
}

function describeS3Endpoint(
  options: CliOptions,
  resolved: ResolvedCliS3Endpoint,
): { status: 'enabled' | 'disabled'; region: string; buckets: string[] } {
  if (!resolved.requested) return { status: 'disabled', region: 'us-east-1', buckets: [] }
  // 环境变量方式不携带密钥时 s3Endpoint 可能为空，region/buckets 仍要反映环境配置。
  const envBuckets = process.env.SUPACLOUD_LITE_S3_ENDPOINT_BUCKETS
    ? commaSeparated(process.env.SUPACLOUD_LITE_S3_ENDPOINT_BUCKETS)
    : []
  return {
    status: 'enabled',
    region: resolved.s3Endpoint?.region
      ?? options.s3EndpointRegion
      ?? process.env.SUPACLOUD_LITE_S3_ENDPOINT_REGION
      ?? 'us-east-1',
    buckets: resolved.s3Endpoint?.bucketScope ?? options.s3EndpointBuckets ?? envBuckets,
  }
}

function formatCompat(matrix: Awaited<ReturnType<typeof buildVersionMatrix>>): string {
  const lines = ['Supabase compatibility matrix (not deployed)']
  for (const row of matrix) {
    lines.push(`- [${row.checked ? 'x' : ' '}] ${row.component} ${row.declared_version}${row.blocker ? ` — ${row.blocker}` : ''}`)
  }
  lines.push('deployed: false')
  return `${lines.join('\n')}\n`
}

function printHelp(): void {
  console.log(`supacloud-lite - Bun-native Supabase-compatible backend on PGlite or native PostgreSQL

Usage: supacloud-lite [command] [options]

Commands:
  start                 start the single-project server
  dev                   start local server with ZModel incremental codegen watch & Trace Waterfall UI
  handoff               print the agent JSON handoff and exit
  complete              run the existing RLS reconcile; skipped checks are not done
  migrate               apply pending supabase/migrations/*.sql
  status                list applied migrations
  keys                  print the anon key
  keys --service-role   operator-only privileged key; never pass it to an agent
  auth create-user      create a local Auth user (live via Control RPC when running)
  auth dev-tokens       mint dev-only authenticated JWTs for userA/userB/admin (non-strict only)
  gen types             emit Supabase-shaped TypeScript database types
  db reset              reset initialized database/storage and re-run migrations
  db diff               print schema changes outside migrations
  db pull [name]        write live schema changes to schema-drafts for review
  db check              reconcile database module manifests (@supacloud/db) against the live catalog
  snapshot create       create a compressed database/storage/secrets snapshot
  snapshot restore <f>  restore a snapshot into an empty target
  upgrade               snapshot first, then apply pending migrations
  inspect               show table rows and sizes
  doctor                report Lite capability and replication readiness
  import                import a local Supabase project and print a verify checklist
  compat                print the supabase-js, CLI, Realtime, Storage, and Edge Functions matrix
  version               print the package version

Fresh projects must run "supacloud-lite migrate" before "db reset".

Options:
  -p, --port <n>          port (default 54321)
      --host <host>       bind host (default 127.0.0.1)
      --api-url <url>     public API URL used by Auth and Functions
      --site-url <url>    frontend URL used as the default Auth redirect
      --project-dir <p>   project containing supabase/ (default cwd)
      --state-dir <p>     state root (default .supacloud-lite)
      --data-dir <p>      PGlite data directory
      --storage-dir <p>   object storage directory
      --storage-backend <b> fs, memory, or s3 (default fs)
      --s3-prefix <p>      optional key prefix for the s3 backend
      --s3-endpoint       expose the inbound S3-compatible endpoint at /storage/v1/s3
                           (generates a one-process access key when no keys are given)
      --s3-endpoint-access-key-id <id>          S3 access key id for the inbound endpoint
      --s3-endpoint-secret-access-key-stdin      read the S3 secret access key from stdin
      --s3-endpoint-region <r>                  SigV4 region (default us-east-1)
      --s3-endpoint-buckets <list>              restrict the endpoint to these buckets
      --engine <e>         pglite (default) or native (macOS/glibc Linux x64/arm64)
      --replication-profile <p> optional powersync profile (native only)
      --replication-host <ip> database listener (default 127.0.0.1)
      --replication-port <n> database listener port (default 54322)
      --replication-allow-cidrs <list> explicit client CIDRs
      --powersync-tables <list> schema-qualified publication table allowlist
      --replication-tls-cert <p> PostgreSQL TLS certificate
      --replication-tls-key <p> PostgreSQL TLS private key
      --memory            use an in-memory PGlite database
      --json              agent handoff for start/keys; JSON for doctor/migrate/status/auth/complete
      --studio            print Local Studio dashboard URL for dev/start (loopback only)
      --apphost [file]    start multi-process AppHost services from supacloud.apphost.json
      --types-output <p>  dev: write regenerated database.types.ts to this path
      --users <list>      auth dev-tokens: comma-separated persona labels (default userA,userB,admin)
      --from <dir>        import: Supabase project directory to read
      --report <file>     import: also write the JSON report to this path
      --email <email>     auth create-user: account email
      --password-stdin    auth create-user: read one password line from redirected stdin
      --email-confirm     auth create-user: explicitly mark the email as confirmed
      --runtime-mode      development (default) or strict
      --postgres-dir      operator-managed PostgreSQL installation (native only)
      --identity-module   trusted external identity bridge module
      --external-auth-proxy-issuer <url>
                           proxy OAuth token/userinfo/logout to this external issuer
      --external-auth-proxy-redirect-origin <origin>
                           allowed logout redirect origin (repeatable list via commas)
  -o, --output <p>        output file for gen types
  -f, --file <name>       migration suffix for db diff
  --baseline             db pull: write and record already-present schema as a migration
      --module-file <p>   database module manifest for start/handoff/complete/db check
                          (default supabase/db/modules.ts)
      --force             replace non-empty restore targets and retain rollback copies
`)
}

function formatStorage(backend: ProjectRuntimeOptions['storageBackend'] | 'custom', storageDir: string): string {
  if (backend === 's3') return 'S3 remote (S3_*/AWS_* credentials)'
  if (backend === 'memory') return 'in-memory'
  if (backend === 'custom') return 'custom driver'
  return storageDir
}

function formatDatabaseEngine(engine: NonNullable<ProjectRuntimeOptions['engine']>, dataDir?: string): string {
  const label = engine === 'native' ? 'Native PostgreSQL' : 'PGlite'
  return dataDir ? `${label} (${dataDir})` : `${label} (memory)`
}

let exitCode: number = 0
try {
  await main()
} catch (error) {
  await writeStandardError(`${error instanceof Error ? error.message : String(error)}\n`)
  exitCode = 1
}
process.exit(exitCode || Number(process.exitCode ?? 0))
