import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface RustLiteServerLaunchOptions {
  readonly host?: string
  readonly port?: number
  readonly dataDir?: string
  readonly projectRef?: string
  readonly jwtSecret?: string
}

export function resolveRustLiteServerBinary(): {
  readonly binaryPath: string
  readonly prefixArgs: readonly string[]
} | null {
  const explicit = process.env.SUPACLOUD_LITE_NATIVE_BIN?.trim()
  if (explicit && existsSync(explicit)) {
    return { binaryPath: explicit, prefixArgs: [] }
  }
  const here = dirname(fileURLToPath(import.meta.url))
  const repoRoot = resolve(here, '../../..')
  for (const candidate of [
    resolve(repoRoot, 'crates/target/release/supacloud-lite'),
    resolve(repoRoot, 'crates/target/debug/supacloud-lite'),
    resolve(repoRoot, 'dist/supacloud-lite'),
    '/usr/local/bin/supacloud-lite',
    '/opt/supacloud/current/core/bin/supacloud-lite',
  ]) {
    if (existsSync(candidate)) {
      return { binaryPath: candidate, prefixArgs: [] }
    }
  }
  for (const candidate of [
    resolve(repoRoot, 'crates/target/release/supacloud-platformd'),
    resolve(repoRoot, 'crates/target/debug/supacloud-platformd'),
    '/usr/local/bin/supacloud-platformd',
    '/opt/supacloud/current/core/bin/supacloud-platformd',
  ]) {
    if (existsSync(candidate)) {
      return { binaryPath: candidate, prefixArgs: ['lite-server'] }
    }
  }
  return null
}

export function spawnRustLiteFullStackServer(
  options: RustLiteServerLaunchOptions = {},
): ChildProcess {
  const resolved = resolveRustLiteServerBinary()
  if (!resolved) {
    throw new Error(
      'supacloud-lite Rust binary not found; build crates/lite-server or crates/platformd first',
    )
  }
  const args: string[] = [...resolved.prefixArgs, 'serve']
  if (options.host) args.push('--host', options.host)
  if (options.port !== undefined) args.push('--port', String(options.port))
  if (options.dataDir) args.push('--data-dir', options.dataDir)
  if (options.projectRef) args.push('--project-ref', options.projectRef)

  return spawn(resolved.binaryPath, args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      ...(options.jwtSecret ? { SUPACLOUD_LITE_JWT_SECRET: options.jwtSecret } : {}),
    },
  })
}
