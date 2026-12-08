import { afterEach, describe, expect, test } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { testTimeout } from './helpers/timeouts.js'

const cliPath = resolve(import.meta.dir, '../src/cli.ts')
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createTempProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'supacloud-lite-rpc-'))
  tempDirs.push(dir)
  await mkdir(join(dir, 'supabase', 'migrations'), { recursive: true })
  await mkdir(join(dir, 'supabase', 'functions', 'hello'), { recursive: true })
  await mkdir(join(dir, 'supabase', 'db'), { recursive: true })
  await writeFile(
    join(dir, 'supabase', 'config.toml'),
    'project_id = "rpc-test"\n[auth]\nenabled = true\nminimum_password_length = 8\n',
  )
  await writeFile(
    join(dir, 'supabase', 'migrations', '20261201000000_init.sql'),
    `create table public.notes (
  id serial primary key,
  owner_id uuid not null,
  body text not null
);
alter table public.notes enable row level security;
create policy "notes_owner_all" on public.notes
  for all to authenticated
  using (auth.uid() = owner_id)
  with check (auth.uid() = owner_id);
`,
  )
  await writeFile(
    join(dir, 'supabase', 'db', 'modules.ts'),
    `export default [{
  name: 'notes',
  tables: ['public.notes'],
  policies: [
    {
      name: 'notes_owner_all',
      table: 'public.notes',
      operation: 'all',
      roles: ['authenticated'],
      source: '../migrations/20261201000000_init.sql',
    },
  ],
  functions: [],
  triggers: [],
  grants: [],
}];\n`,
  )
  await writeFile(
    join(dir, 'supabase', 'functions', 'hello', 'index.ts'),
    `export default function () {
  return new Response(JSON.stringify({ version: 1 }), {
    headers: { 'content-type': 'application/json' },
  });
}\n`,
  )
  return dir
}

function startLiteProcess(projectDir: string, command: 'start' | 'dev', extraArgs: string[] = []) {
  const proc = Bun.spawn(
    [process.execPath, '--no-env-file', cliPath, command, '--project-dir', projectDir, '--port', '0', '--json', ...extraArgs],
    {
      cwd: projectDir,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  let resolveReady!: (handoff: { url: string; anon_key: string }) => void
  let rejectReady!: (err: Error) => void
  const ready = new Promise<{ url: string; anon_key: string }>((res, rej) => {
    resolveReady = res
    rejectReady = rej
  })

  const stdoutReader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let settled = false
  let stderrText = ''

  void (async () => {
    try {
      while (true) {
        const { done, value } = await stdoutReader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const newline = buffer.indexOf('\n')
        if (!settled && newline !== -1) {
          const line = buffer.slice(0, newline).trim()
          if (line.startsWith('{')) {
            settled = true
            resolveReady(JSON.parse(line) as { url: string; anon_key: string })
          }
        }
      }
      if (!settled) {
        settled = true
        rejectReady(new Error(`Lite exited before handoff: ${stderrText}`))
      }
    } catch (err) {
      if (!settled) {
        settled = true
        rejectReady(err instanceof Error ? err : new Error(String(err)))
      }
    }
  })()

  void (async () => {
    stderrText = await new Response(proc.stderr).text()
  })()

  const stop = async () => {
    try {
      proc.kill('SIGTERM')
    } catch {
      // ignore
    }
    await proc.exited
  }

  return { ready, stop, getStderr: () => stderrText }
}

async function runLiteCli(projectDir: string, args: string[], stdinText?: string) {
  const proc = Bun.spawn([process.execPath, '--no-env-file', cliPath, ...args], {
    cwd: projectDir,
    stdin: stdinText === undefined ? 'ignore' : new Blob([stdinText]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

describe('Control RPC & dev hot reload', () => {
  test('routes migrate, status, inspect, gen types, db check, complete, auth create-user/dev-tokens and db reset to running Lite instance', async () => {
    const projectDir = await createTempProject()
    const server = startLiteProcess(projectDir, 'start')
    try {
      const handoff = await server.ready

      // 1. status & inspect while running
      const statusRes = await runLiteCli(projectDir, ['status', '--project_dir', projectDir, '--json'])
      expect(statusRes.exitCode).toBe(0)
      expect(JSON.parse(statusRes.stdout).applied).toHaveLength(1)

      const inspectRes = await runLiteCli(projectDir, ['inspect', '--project-dir', projectDir])
      expect(inspectRes.exitCode).toBe(0)
      expect(inspectRes.stdout).toContain('notes')

      // 2. add new forward migration and run migrate live without stopping server
      await writeFile(
        join(projectDir, 'supabase', 'migrations', '20261202000000_tags.sql'),
        'create table public.tags (id serial primary key, label text not null);\n',
      )
      const migRes = await runLiteCli(projectDir, ['migrate', '--project-dir', projectDir, '--json'])
      expect(migRes.exitCode).toBe(0)
      expect(JSON.parse(migRes.stdout).applied).toHaveLength(2)

      // 3. gen types live sees new table
      const typesRes = await runLiteCli(projectDir, ['gen', 'types', '--project-dir', projectDir])
      expect(typesRes.exitCode).toBe(0)
      expect(typesRes.stdout).toContain('tags:')

      // 4. db check & complete live
      const checkRes = await runLiteCli(projectDir, ['db', 'check', '--project-dir', projectDir])
      expect(checkRes.exitCode).toBe(0)

      const completeRes = await runLiteCli(projectDir, ['complete', '--project-dir', projectDir, '--json'])
      expect(completeRes.exitCode).toBe(0)
      expect(JSON.parse(completeRes.stdout).done).toBe(true)

      // 5. auth create-user live
      const userRes = await runLiteCli(
        projectDir,
        ['auth', 'create-user', '--project-dir', projectDir, '--email', 'live@example.com', '--password-stdin', '--email-confirm', '--json'],
        'live-password-123\n',
      )
      expect(userRes.exitCode).toBe(0)
      expect(JSON.parse(userRes.stdout).email).toBe('live@example.com')

      // 6. auth dev-tokens live & verify multi-user RLS isolation
      const tokensRes = await runLiteCli(projectDir, ['auth', 'dev-tokens', '--project-dir', projectDir, '--json'])
      expect(tokensRes.exitCode).toBe(0)
      const parsedTokens = JSON.parse(tokensRes.stdout) as {
        mode: string
        anon_token: string
        users: Array<{ label: string; id: string; access_token: string }>
      }
      expect(parsedTokens.mode).toBe('development')
      expect(tokensRes.stdout).not.toContain('service_role')
      expect(parsedTokens.users.map((u) => u.label)).toEqual(['userA', 'userB', 'admin'])

      const userA = parsedTokens.users.find((u) => u.label === 'userA')!
      const userB = parsedTokens.users.find((u) => u.label === 'userB')!

      const clientA = createClient(handoff.url, handoff.anon_key, {
        global: { headers: { Authorization: `Bearer ${userA.access_token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      })
      const clientB = createClient(handoff.url, handoff.anon_key, {
        global: { headers: { Authorization: `Bearer ${userB.access_token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      })
      const insertA = await clientA.from('notes').insert({ owner_id: userA.id, body: 'secret-a' }).select()
      expect(insertA.error).toBeNull()
      expect(insertA.data).toHaveLength(1)

      const readB = await clientB.from('notes').select('*')
      expect(readB.error).toBeNull()
      expect(readB.data).toEqual([])

      // 7. db reset live
      const resetRes = await runLiteCli(projectDir, ['db', 'reset', '--project-dir', projectDir])
      expect(resetRes.exitCode).toBe(0)
      expect(resetRes.stdout).toContain('reset complete: 2 migration(s) applied')
    } finally {
      await server.stop()
    }
  }, testTimeout(60_000))

  test('dev mode hot-reloads edge functions, migrations, and database.types.ts', async () => {
    const projectDir = await createTempProject()
    const typesPath = join(projectDir, 'src', 'database.types.ts')
    const server = startLiteProcess(projectDir, 'dev', ['--types-output', typesPath])
    try {
      const handoff = await server.ready

      // Initial function v1
      const res1 = await fetch(`${handoff.url}/functions/v1/hello`, {
        headers: { apikey: handoff.anon_key, authorization: `Bearer ${handoff.anon_key}` },
      })
      expect(res1.status).toBe(200)
      expect(await res1.json()).toEqual({ version: 1 })

      // Initial database.types.ts generated
      const initialTypes = await readFile(typesPath, 'utf8')
      expect(initialTypes).toContain('notes:')

      // Update function to v2
      await writeFile(
        join(projectDir, 'supabase', 'functions', 'hello', 'index.ts'),
        `export default function () {
  return new Response(JSON.stringify({ version: 2 }), {
    headers: { 'content-type': 'application/json' },
  });
}\n`,
      )
      // Poll up to 4s for hot-reload
      let version = 1
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 100))
        const r = await fetch(`${handoff.url}/functions/v1/hello`, {
          headers: { apikey: handoff.anon_key, authorization: `Bearer ${handoff.anon_key}` },
        })
        const json = (await r.json()) as { version?: number }
        if (json.version === 2) {
          version = 2
          break
        }
      }
      expect(version).toBe(2)

      // Add a migration and verify auto-apply + database.types.ts refresh
      await writeFile(
        join(projectDir, 'supabase', 'migrations', '20261203000000_projects.sql'),
        'create table public.projects (id serial primary key, title text not null);\n',
      )
      let refreshed = false
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 100))
        const updatedTypes = await readFile(typesPath, 'utf8').catch(() => '')
        if (updatedTypes.includes('projects:')) {
          refreshed = true
          break
        }
      }
      expect(refreshed).toBe(true)
    } finally {
      await server.stop()
    }
  }, testTimeout(60_000))

  test('[lite.dev] seed_users auto-provisions confirmed users on startup and sets default auth dev-tokens personas', async () => {
    const projectDir = await createTempProject()
    await writeFile(
      join(projectDir, 'supabase', 'config.toml'),
      'project_id = "seed-users-test"\n[auth]\nenabled = true\nminimum_password_length = 8\n[lite.dev]\nseed_users = ["alice@dev.local", "userB"]\n',
    )
    const server = startLiteProcess(projectDir, 'dev')
    try {
      await server.ready
      const tokensRes = await runLiteCli(projectDir, ['auth', 'dev-tokens', '--project-dir', projectDir, '--json'])
      expect(tokensRes.exitCode).toBe(0)
      const parsed = JSON.parse(tokensRes.stdout) as {
        users: Array<{ label: string; email: string; access_token: string }>
      }
      expect(parsed.users.map((u) => u.email)).toEqual(['alice@dev.local', 'userb@dev.supacloud.local'])
      expect(tokensRes.stdout).not.toContain('service_role')
    } finally {
      await server.stop()
    }
  }, testTimeout(60_000))
})
