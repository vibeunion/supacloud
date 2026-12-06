import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ingestOtlpJsonToTraceBuffer } from './runtime/trace-buffer.js'
export { ingestOtlpJsonToTraceBuffer }
import type { AppHostRuntimeHandle, AppHostServiceSnapshotLike } from './runtime/types.js'

export interface AppHostServiceSpec {
  readonly name: string
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly autoRestart?: boolean
}

export interface AppHostManifest {
  readonly services: readonly AppHostServiceSpec[]
}

export interface AppHostOrchestratorOptions {
  readonly manifest: AppHostManifest
  readonly projectDir: string
  readonly apiUrl: string
  readonly anonKey: string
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
    const child = spawn(entry.spec.command, [...(entry.spec.args ?? [])], {
      cwd: entry.cwd,
      env: {
        ...process.env,
        SUPABASE_URL: this.options.apiUrl,
        SUPABASE_ANON_KEY: this.options.anonKey,
        SUPACLOUD_LOCAL_URL: this.options.apiUrl,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${this.options.apiUrl.replace(/\/+$/, '')}/_supacloud/v1/traces`,
        OTEL_SERVICE_NAME: entry.spec.name,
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
    })
  }
  return { services }
}
