import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createBackend, type SupaCloudLiteBackend } from './runtime/index.js'
import { serveBun } from './runtime/node/bun-server.js'
import { ingestOtlpJsonToTraceBuffer, type LiteTraceSpan } from './runtime/trace-buffer.js'
export { ingestOtlpJsonToTraceBuffer }
import type { AppHostRuntimeHandle, AppHostServiceSnapshotLike } from './runtime/types.js'

export interface AppHostServiceSpec {
  readonly name: string
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly autoRestart?: boolean
  readonly url?: string
  readonly exposeBridge?: boolean
}

export interface AppHostManifest {
  readonly services: readonly AppHostServiceSpec[]
}

export interface AppHostOrchestratorOptions {
  readonly manifest: AppHostManifest
  readonly projectDir: string
  readonly apiUrl: string
  readonly anonKey: string
  readonly modelBridgeToken?: string
  readonly maxLogLines?: number
}

interface ManagedProcessState {
  spec: AppHostServiceSpec
  cwd: string
  status: 'stopped' | 'starting' | 'running' | 'crashed'
  child: ChildProcessWithoutNullStreams | null
  pid: number | null
  restarts: number
  exitCode: number | null
  logs: string[]
  stopping: boolean
}

/**
 * `.NET Aspire`-inspired local multi-process AppHost orchestrator.
 * Automatically injects `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPACLOUD_LOCAL_URL`,
 * and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` into child services.
 */
export class AppHostOrchestrator implements AppHostRuntimeHandle {
  private readonly maxLogLines: number
  private readonly entries = new Map<string, ManagedProcessState>()

  constructor(private readonly options: AppHostOrchestratorOptions) {
    this.maxLogLines = options.maxLogLines ?? 200
    for (const spec of options.manifest.services) {
      this.entries.set(spec.name, {
        spec,
        cwd: spec.cwd ? resolve(options.projectDir, spec.cwd) : options.projectDir,
        status: 'stopped',
        child: null,
        pid: null,
        restarts: 0,
        exitCode: null,
        logs: [],
        stopping: false,
      })
    }
  }

  private appendLog(entry: ManagedProcessState, stream: 'stdout' | 'stderr', text: string): void {
    for (const rawLine of text.split(/\r?\n/)) {
      if (!rawLine) continue
      entry.logs.push(`[${stream}] ${rawLine}`)
      if (entry.logs.length > this.maxLogLines) {
        entry.logs.shift()
      }
    }
  }

  startAll(): void {
    for (const name of this.entries.keys()) {
      this.startService(name)
    }
  }

  startService(name: string): boolean {
    const entry = this.entries.get(name)
    if (!entry) return false
    if (entry.child) return true

    entry.stopping = false
    entry.status = 'starting'
    entry.exitCode = null
    const allowBridge =
      Boolean(this.options.modelBridgeToken) &&
      entry.spec.name !== 'web' &&
      entry.spec.exposeBridge !== false
    const child = spawn(entry.spec.command, [...(entry.spec.args ?? [])], {
      cwd: entry.cwd,
      env: {
        ...process.env,
        SUPABASE_URL: this.options.apiUrl,
        SUPABASE_ANON_KEY: this.options.anonKey,
        SUPACLOUD_LOCAL_URL: this.options.apiUrl,
        VITE_SUPABASE_URL: this.options.apiUrl,
        VITE_SUPABASE_ANON_KEY: this.options.anonKey,
        NEXT_PUBLIC_SUPABASE_URL: this.options.apiUrl,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: this.options.anonKey,
        PUBLIC_SUPABASE_URL: this.options.apiUrl,
        PUBLIC_SUPABASE_ANON_KEY: this.options.anonKey,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${this.options.apiUrl.replace(/\/+$/, '')}/_supacloud/v1/traces`,
        OTEL_SERVICE_NAME: entry.spec.name,
        ...(allowBridge && this.options.modelBridgeToken
          ? { SUPACLOUD_LITE_MODEL_BRIDGE_TOKEN: this.options.modelBridgeToken }
          : {}),
        ...(entry.spec.env ?? {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    entry.child = child
    entry.pid = child.pid ?? null
    entry.status = 'running'

    child.stdout.on('data', (chunk: Buffer) => {
      this.appendLog(entry, 'stdout', chunk.toString('utf8'))
    })
    child.stderr.on('data', (chunk: Buffer) => {
      this.appendLog(entry, 'stderr', chunk.toString('utf8'))
    })
    child.on('exit', (code: number | null) => {
      if (entry.child === child) {
        entry.child = null
        entry.pid = null
      }
      entry.exitCode = code
      if (entry.stopping || code === 0) {
        entry.status = 'stopped'
      } else {
        entry.status = 'crashed'
      }
    })
    return true
  }

  async stopService(name: string): Promise<boolean> {
    const entry = this.entries.get(name)
    if (!entry) return false
    const child = entry.child
    if (!child) {
      entry.status = 'stopped'
      return true
    }
    entry.stopping = true
    await new Promise<void>((resolveStop) => {
      let settled = false
      const done = () => {
        if (!settled) {
          settled = true
          resolveStop()
        }
      }
      child.once('exit', done)
      child.kill('SIGTERM')
      setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
          done()
        }
      }, 1_500)
    })
    return true
  }

  async restartService(name: string): Promise<boolean> {
    const entry = this.entries.get(name)
    if (!entry) return false
    await this.stopService(name)
    entry.restarts += 1
    return this.startService(name)
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((name) => this.stopService(name)))
  }

  serviceUrl(name: string): string | null {
    const entry = this.entries.get(name)
    if (!entry) return null
    if (entry.spec.url?.trim()) return entry.spec.url.trim().replace(/\/+$/, '')
    const portRaw = entry.spec.env?.['PORT']
    const port = portRaw && /^\d+$/.test(portRaw) ? portRaw : (name === 'web' ? '5173' : '3000')
    return `http://127.0.0.1:${port}`
  }

  snapshot(): AppHostServiceSnapshotLike[] {
    return [...this.entries.values()].map((entry) => ({
      name: entry.spec.name,
      command: entry.spec.command,
      args: [...(entry.spec.args ?? [])],
      cwd: entry.cwd,
      status: entry.status,
      pid: entry.pid,
      restarts: entry.restarts,
      exitCode: entry.exitCode,
      recentLogs: [...entry.logs],
    }))
  }
}

export async function loadAppHostManifest(projectDir: string, explicitPath?: string): Promise<AppHostManifest | null> {
  const candidates = explicitPath
    ? [resolve(projectDir, explicitPath)]
    : [
        resolve(projectDir, 'supacloud.apphost.json'),
        resolve(projectDir, '.supacloud-lite', 'apphost.json'),
      ]
  const found = candidates.find((c) => existsSync(c))
  if (!found) return null
  const parsed = JSON.parse(await readFile(found, 'utf8')) as { services?: unknown }
  if (!parsed || !Array.isArray(parsed.services)) {
    throw new Error(`Invalid AppHost manifest at ${found}: expected { services: [...] }`)
  }
  const services: AppHostServiceSpec[] = []
  for (const item of parsed.services) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec['name'] !== 'string' || typeof rec['command'] !== 'string') continue
    services.push({
      name: rec['name'],
      command: rec['command'],
      ...(Array.isArray(rec['args']) ? { args: rec['args'].filter((a): a is string => typeof a === 'string') } : {}),
      ...(typeof rec['cwd'] === 'string' ? { cwd: rec['cwd'] } : {}),
      ...(rec['env'] && typeof rec['env'] === 'object' ? { env: rec['env'] as Record<string, string> } : {}),
      ...(typeof rec['url'] === 'string' ? { url: rec['url'] } : {}),
      ...(typeof rec['exposeBridge'] === 'boolean' ? { exposeBridge: rec['exposeBridge'] } : {}),
    })
  }
  return { services }
}

export interface AppHostTestHarnessOptions {
  readonly projectDir?: string
  readonly services?: readonly AppHostServiceSpec[]
  readonly seedSql?: string
}

export interface AppHostTestHarness {
  readonly apiUrl: string
  readonly anonKey: string
  readonly serviceRoleKey: string
  readonly backend: SupaCloudLiteBackend
  readonly appHost: AppHostOrchestrator
  fetchApi(path: string, init?: RequestInit): Promise<Response>
  waitForService(name: string, timeoutMs?: number): Promise<AppHostServiceSnapshotLike>
  getTraces(): LiteTraceSpan[]
  clearTraces(): void
  assertNoNPlusOne(options?: { readonly maxRepeatsPerTrace?: number }): void
  dispose(): Promise<void>
}

/**
 * `.NET Aspire`-inspired zero-Docker E2E integration test harness booting an
 * ephemeral `supacloud-lite` loopback HTTP/PGlite server alongside child AppHost
 * services, OTLP trace assertions, and N+1 span detection.
 */
export async function createAppHostTestHarness(
  options: AppHostTestHarnessOptions = {},
): Promise<AppHostTestHarness> {
  const modelBridgeBytes = crypto.getRandomValues(new Uint8Array(32))
  const modelBridgeToken = Array.from(modelBridgeBytes, (b) => b.toString(16).padStart(2, '0')).join('')
  const backend = await createBackend({ host: '127.0.0.1', log: () => {}, modelBridgeToken })
  const server = await serveBun(backend, { host: '127.0.0.1', port: 0 })

  const projectDir = options.projectDir ?? process.cwd()
  const appHost = new AppHostOrchestrator({
    manifest: { services: options.services ?? [] },
    projectDir,
    apiUrl: server.url,
    anonKey: backend.anonKey,
    modelBridgeToken,
  })

  try {
    if (options.seedSql && options.seedSql.trim()) {
      await backend.db.engine.exec(options.seedSql)
    }
    backend.setAppHost(appHost)
    if (options.services && options.services.length > 0) {
      appHost.startAll()
    }
  } catch (err) {
    await appHost.stopAll().catch(() => {})
    await server.close().catch(() => {})
    await backend.close().catch(() => {})
    throw err
  }

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await appHost.stopAll()
    await server.close()
    await backend.close()
  }

  return {
    apiUrl: server.url,
    anonKey: backend.anonKey,
    serviceRoleKey: backend.serviceRoleKey,
    backend,
    appHost,
    fetchApi(path: string, init: RequestInit = {}) {
      const url = path.startsWith('http://') || path.startsWith('https://')
        ? path
        : `${server.url}${path.startsWith('/') ? path : `/${path}`}`
      const headers = new Headers(init.headers)
      if (!headers.has('apikey')) headers.set('apikey', backend.anonKey)
      return fetch(url, { ...init, headers })
    },
    async waitForService(name: string, timeoutMs = 5_000): Promise<AppHostServiceSnapshotLike> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const snap = appHost.snapshot().find((s) => s.name === name)
        if (!snap) {
          throw new Error(`Unknown AppHost service "${name}"`)
        }
        if (snap.status === 'running') return snap
        if (snap.status === 'crashed') {
          throw new Error(`AppHost service "${name}" crashed (exitCode=${String(snap.exitCode)})`)
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      throw new Error(`Timed out waiting ${timeoutMs}ms for AppHost service "${name}"`)
    },
    getTraces() {
      return backend.traces.list({ limit: 500 })
    },
    clearTraces() {
      backend.traces.clear()
    },
    assertNoNPlusOne(opts) {
      const maxRepeats = opts?.maxRepeatsPerTrace ?? 5
      const counts = new Map<string, { traceId: string; target: string; count: number }>()
      for (const span of backend.traces.list({ limit: 1000 })) {
        const target = `${span.method ?? span.layer} ${(span.path ?? span.name).split('?')[0]}`
        const key = `${span.traceId}::${target}`
        const current = counts.get(key) ?? { traceId: span.traceId, target, count: 0 }
        current.count += 1
        counts.set(key, current)
        if (current.count > maxRepeats) {
          throw new Error(
            `N+1 trace assertion failed: trace "${current.traceId}" repeated "${current.target}" ${current.count} times (limit ${maxRepeats})`,
          )
        }
      }
    },
    dispose,
  }
}
