import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createCodeDbCheckpoint,
  listCodeDbCheckpoints,
  rollbackCodeDbCheckpoint,
} from '../src/checkpoint.js'
import { createBackend } from '../src/runtime/index.js'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supacloud-lite-cp-'))
  dirs.push(dir)
  Bun.spawnSync(['git', '-C', dir, 'init'], { stdout: 'ignore', stderr: 'ignore' })
  Bun.spawnSync(['git', '-C', dir, 'config', 'user.email', 'test@supacloud.local'], { stdout: 'ignore', stderr: 'ignore' })
  Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Test'], { stdout: 'ignore', stderr: 'ignore' })
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'App.tsx'), 'export const version = 1;\n')
  Bun.spawnSync(['git', '-C', dir, 'add', '.'], { stdout: 'ignore', stderr: 'ignore' })
  Bun.spawnSync(['git', '-C', dir, 'commit', '-m', 'init'], { stdout: 'ignore', stderr: 'ignore' })
  return dir
}

describe('supacloud-lite coupled code + DB time-travel checkpoints', () => {
  test('creates checkpoint, mutates code and DB, then rolls both back atomically', async () => {
    const dir = initTempGitRepo()
    const backend = await createBackend({ memory: true, host: '127.0.0.1', log: () => {} })

    try {
      await backend.db.exec(`
        CREATE TABLE public.boards (
          id integer PRIMARY KEY,
          title text NOT NULL
        );
        INSERT INTO public.boards (id, title) VALUES (1, 'Initial Board');
      `)

      const cp1 = await createCodeDbCheckpoint({
        projectDir: dir,
        label: 'Before AI edit',
        turnId: 'turn-1',
        db: backend.db,
      })
      expect(cp1.dbMode).toBe('logical_db')
      expect(cp1.tablesCount).toBe(1)
      expect(cp1.totalRows).toBe(1)

      // Simulate broken AI edit: overwrite file, add untracked file, mutate DB row, and add rogue table
      writeFileSync(join(dir, 'src', 'App.tsx'), 'export const version = 999; // broken\n')
      writeFileSync(join(dir, 'src', 'BrokenExtra.tsx'), 'export const broken = true;\n')
      await backend.db.exec(`
        INSERT INTO public.boards (id, title) VALUES (2, 'Corrupted Row');
        CREATE TABLE public.rogue_table (id integer PRIMARY KEY);
      `)

      const rollback = await rollbackCodeDbCheckpoint({
        projectDir: dir,
        checkpointId: cp1.id,
        db: backend.db,
      })
      expect(rollback.restoredFiles).toBe(true)
      expect(rollback.restoredDb).toBe(true)
      expect(rollback.safetyCheckpoint?.label).toBe(`pre-rollback:${cp1.id}`)

      // Code restored and extra untracked file removed
      expect(readFileSync(join(dir, 'src', 'App.tsx'), 'utf8')).toBe('export const version = 1;\n')
      expect(existsSync(join(dir, 'src', 'BrokenExtra.tsx'))).toBe(false)

      // DB rows & schema restored
      const boards = await backend.db.query<{ id: number; title: string }>(
        'SELECT id, title FROM public.boards ORDER BY id'
      )
      expect(boards.rows).toEqual([{ id: 1, title: 'Initial Board' }])
      const rogueCheck = await backend.db.query<{ reg: string | null }>(
        `SELECT to_regclass('public.rogue_table')::text AS reg`
      )
      expect(rogueCheck.rows[0]?.reg).toBeNull()

      const list = await listCodeDbCheckpoints(dir)
      expect(list.length).toBe(2)
      expect(rollback.safetyCheckpoint).not.toBeNull()
      expect(list[0]?.id).toBe(rollback.safetyCheckpoint!.id)
      expect(list[1]?.id).toBe(cp1.id)
    } finally {
      await backend.close()
    }
  })

  test('exposes loopback-only /_supacloud/debug/checkpoints/capture and restore endpoints', async () => {
    const backend = await createBackend({ memory: true, host: '127.0.0.1', log: () => {} })
    try {
      await backend.db.exec(`
        CREATE TABLE public.notes (id integer PRIMARY KEY, body text NOT NULL);
        INSERT INTO public.notes (id, body) VALUES (1, 'v1');
      `)

      const capRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/checkpoints/capture', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ schema: 'public' }),
      })
      expect(capRes.status).toBe(200)
      const snapshot = await capRes.json()

      await backend.db.exec(`INSERT INTO public.notes (id, body) VALUES (2, 'v2');`)

      const restRes = await backend.fetch('http://127.0.0.1/_supacloud/debug/checkpoints/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ snapshot }),
      })
      expect(restRes.status).toBe(200)
      const rows = await backend.db.query<{ id: number; body: string }>('SELECT id, body FROM public.notes')
      expect(rows.rows).toEqual([{ id: 1, body: 'v1' }])
    } finally {
      await backend.close()
    }
  })
})
