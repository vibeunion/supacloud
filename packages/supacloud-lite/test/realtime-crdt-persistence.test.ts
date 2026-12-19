import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  createBackend,
  RealtimeEngine,
  RetentionService,
  type RealtimeSocketLike,
  type SupaCloudLiteBackend,
} from '../src/runtime/index.js'
import { openRealtimeCore, type OpenedRealtimeCore } from '../src/runtime/realtime/core-asset.js'
import { realtimeCoreLibraryName } from '../src/runtime/realtime/core-ffi.js'
import type { RealtimeProtocolCore } from '../src/runtime/realtime/engine.js'

const packageDir = resolve(import.meta.dir, '..')
const libraryName = realtimeCoreLibraryName()
const libraryPath = [
  join(packageDir, '..', '..', 'crates', 'realtime-core', 'target', 'release', libraryName),
  join(packageDir, '..', '..', 'crates', 'target', 'release', libraryName),
  join(packageDir, '..', '..', 'crates', 'realtime-core', 'target', 'debug', libraryName),
  join(packageDir, '..', '..', 'crates', 'target', 'debug', libraryName),
  join(packageDir, 'dist', 'native', libraryName),
].find((candidate) => existsSync(candidate))

const describeNative = libraryPath ? describe : describe.skip

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

/**
 * Build a deterministic Yjs v1 root-text insert update (`clientId` in `1..127`,
 * `clock = 0`, root `Y.Text("doc")` insert) verified against `yrs::Update::decode_v1`.
 */
function buildYjsV1Insert(clientId: number, text: string): Uint8Array {
  const docName = utf8Encoder.encode('doc')
  const content = utf8Encoder.encode(text)
  const out = new Uint8Array(9 + docName.byteLength + content.byteLength)
  let offset = 0
  out[offset++] = 1
  out[offset++] = 1
  out[offset++] = clientId & 0x7f
  out[offset++] = 0
  out[offset++] = 4
  out[offset++] = 1
  out[offset++] = docName.byteLength
  out.set(docName, offset)
  offset += docName.byteLength
  out[offset++] = content.byteLength
  out.set(content, offset)
  offset += content.byteLength
  out[offset++] = 0
  return out
}

function encodeBinaryPush(
  topic: string,
  event: string,
  payload: Uint8Array,
  ref = '9',
  joinRef = '1'
): Uint8Array {
  const joinBytes = utf8Encoder.encode(joinRef)
  const refBytes = utf8Encoder.encode(ref)
  const topicBytes = utf8Encoder.encode(topic)
  const eventBytes = utf8Encoder.encode(event)
  const out = new Uint8Array(
    7 +
      joinBytes.byteLength +
      refBytes.byteLength +
      topicBytes.byteLength +
      eventBytes.byteLength +
      payload.byteLength
  )
  out[0] = 3
  out[1] = joinBytes.byteLength
  out[2] = refBytes.byteLength
  out[3] = topicBytes.byteLength
  out[4] = eventBytes.byteLength
  out[5] = 0
  out[6] = 0 // raw binary encoding
  let offset = 7
  for (const part of [joinBytes, refBytes, topicBytes, eventBytes, payload]) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

interface DecodedBinaryBroadcast {
  kind: number
  topic: string
  event: string
  payload: Uint8Array
}

function decodeBinaryBroadcast(frame: Uint8Array): DecodedBinaryBroadcast {
  const kind = frame[0] ?? 0
  const topicLen = frame[1] ?? 0
  const eventLen = frame[2] ?? 0
  const metaLen = frame[3] ?? 0
  const topicStart = 5
  const eventStart = topicStart + topicLen
  const metaStart = eventStart + eventLen
  const payloadStart = metaStart + metaLen
  return {
    kind,
    topic: utf8Decoder.decode(frame.subarray(topicStart, eventStart)),
    event: utf8Decoder.decode(frame.subarray(eventStart, metaStart)),
    payload: frame.subarray(payloadStart),
  }
}

interface DecodedJsonFrame {
  topic: string
  event: string
  payload: Record<string, unknown>
  ref: string | null
}

class CrdtTestSocket implements RealtimeSocketLike {
  readonly jsonFrames: DecodedJsonFrame[] = []
  readonly binaryFrames: Uint8Array[] = []
  private readonly listeners = new Set<() => void>()
  closed = false

  send(data: string | Uint8Array): void {
    if (typeof data === 'string') {
      const parsed = JSON.parse(data) as
        | DecodedJsonFrame
        | [string | null, string | null, string, string, Record<string, unknown>]
      const normalized: DecodedJsonFrame = Array.isArray(parsed)
        ? {
            ref: parsed[1],
            topic: parsed[2],
            event: parsed[3],
            payload: parsed[4] ?? {},
          }
        : parsed
      this.jsonFrames.push(normalized)
    } else {
      this.binaryFrames.push(data)
    }
    for (const listener of [...this.listeners]) listener()
  }

  close(): void {
    this.closed = true
  }

  async waitForReply(ref: string, timeoutMs = 10_000): Promise<DecodedJsonFrame> {
    const existing = this.jsonFrames.find((f) => f.event === 'phx_reply' && f.ref === ref)
    if (existing) return existing
    return new Promise<DecodedJsonFrame>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.listeners.delete(check)
        rejectPromise(new Error(`timed out waiting for phx_reply ref=${ref}`))
      }, timeoutMs)
      const check = () => {
        const hit = this.jsonFrames.find((f) => f.event === 'phx_reply' && f.ref === ref)
        if (!hit) return
        clearTimeout(timer)
        this.listeners.delete(check)
        resolvePromise(hit)
      }
      this.listeners.add(check)
    })
  }

  async waitForBinaryEvent(eventName: string, timeoutMs = 10_000): Promise<DecodedBinaryBroadcast> {
    const findHit = () =>
      this.binaryFrames.map(decodeBinaryBroadcast).find((b) => b.event === eventName)
    const existing = findHit()
    if (existing) return existing
    return new Promise<DecodedBinaryBroadcast>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.listeners.delete(check)
        rejectPromise(new Error(`timed out waiting for binary event=${eventName}`))
      }, timeoutMs)
      const check = () => {
        const hit = findHit()
        if (!hit) return
        clearTimeout(timer)
        this.listeners.delete(check)
        resolvePromise(hit)
      }
      this.listeners.add(check)
    })
  }
}

/**
 * Deterministic commutative/idempotent binary set-union stub used ONLY for the
 * pure-JS PGlite schema/RLS/retention suite when `libsupacloud_realtime_core`
 * is absent on a developer host without a Rust toolchain.
 */
function createDeterministicStubCore(): RealtimeProtocolCore {
  return {
    supportsBinaryV2: true,
    call: () => ({ frames: [], effects: [], errors: [] }),
    mergeYrsUpdates(updates: readonly Uint8Array[]): Uint8Array {
      const segments = new Set<string>()
      for (const u of updates) {
        for (const token of utf8Decoder.decode(u).split('|').filter(Boolean)) {
          segments.add(token)
        }
      }
      return utf8Encoder.encode([...segments].sort().join('|'))
    },
  }
}

describe('Realtime CRDT PostgreSQL persistence, RLS isolation & retention (PGlite)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn().catch(() => {})
    }
  })

  test(
    'enforces RLS privilege isolation on realtime.crdt_snapshots, coalesces burst writes, fences deletes, and sweeps expired rows',
    async () => {
      const backend = await createBackend({
        startRuntimeServices: true,
        realtimeCrdtPersistence: { debounceMs: 40, recoverOnStart: true },
        log: () => {},
      })
      cleanups.push(() => backend.close())

      // 1. Verify anon and authenticated roles cannot read or mutate realtime.crdt_snapshots
      await expect(
        backend.db.withContext({ role: 'anon', claims: null }, (q) =>
          q(`select count(*)::int as n from realtime.crdt_snapshots`)
        )
      ).rejects.toThrow()

      await expect(
        backend.db.withContext(
          { role: 'authenticated', claims: { role: 'authenticated', sub: '00000000-0000-4000-8000-000000000001' } },
          (q) => q(`select count(*)::int as n from realtime.crdt_snapshots`)
        )
      ).rejects.toThrow()

      // service_role is granted administrative inspection access
      const adminProbe = await backend.db.withContext(
        { role: 'service_role', claims: { role: 'service_role' } },
        (q) => q<{ n: number }>(`select count(*)::int as n from realtime.crdt_snapshots`)
      )
      expect(adminProbe.rows[0]?.n).toBe(0)

      // 2. Burst debounce coalescing + epoch-fenced deletion on a real PGlite engine
      const engine = new RealtimeEngine(backend.db, backend.jwtSecret, undefined, {
        core: createDeterministicStubCore(),
        crdtPersistence: { debounceMs: 50, recoverOnStart: true },
      })
      await engine.start()
      cleanups.push(() => engine.stop())

      for (let i = 1; i <= 8; i += 1) {
        engine.applyCrdtUpdate('realtime:burst-room', utf8Encoder.encode(`seg-${i}`))
      }
      await engine.flushCrdtSnapshots()

      const persisted = await engine.getPersistedCrdtSnapshot('realtime:burst-room')
      expect(persisted).not.toBeNull()
      expect(persisted!.revision).toBe(1)
      expect(utf8Decoder.decode(persisted!.snapshot)).toBe(
        'seg-1|seg-2|seg-3|seg-4|seg-5|seg-6|seg-7|seg-8'
      )

      // Schedule a dirty write and immediately delete before debounce fires
      engine.applyCrdtUpdate('realtime:burst-room', utf8Encoder.encode('seg-9'))
      const deleted = await engine.deleteCrdtSnapshot('realtime:burst-room')
      expect(deleted).toBe(true)
      await Bun.sleep(70)
      expect(engine.getCrdtSnapshot('realtime:burst-room')).toBeNull()
      expect(await engine.getPersistedCrdtSnapshot('realtime:burst-room')).toBeNull()

      // 3. RetentionService sweeps aged-out snapshots only when crdtSnapshotDays > 0
      engine.applyCrdtUpdate('realtime:stale-doc', utf8Encoder.encode('old-state'))
      engine.applyCrdtUpdate('realtime:fresh-doc', utf8Encoder.encode('fresh-state'))
      await engine.flushCrdtSnapshots()
      await backend.db.query(
        `update realtime.crdt_snapshots set updated_at = now() - interval '15 days' where topic = $1`,
        ['realtime:stale-doc']
      )

      const defaultRetention = new RetentionService(backend.db, {})
      await defaultRetention.sweep()
      expect(await engine.getPersistedCrdtSnapshot('realtime:stale-doc')).not.toBeNull()

      const activeRetention = new RetentionService(backend.db, { crdtSnapshotDays: 7 })
      await activeRetention.sweep()
      expect(await engine.getPersistedCrdtSnapshot('realtime:stale-doc')).toBeNull()
      expect(await engine.getPersistedCrdtSnapshot('realtime:fresh-doc')).not.toBeNull()
    },
    60_000
  )
})

describeNative('Realtime Yrs CRDT PostgreSQL persistence & cold-start recovery (Rust FFI v2 + PGlite)', () => {
  let opened: OpenedRealtimeCore
  const cleanups: Array<() => Promise<void>> = []

  beforeAll(async () => {
    opened = await openRealtimeCore({ path: libraryPath, ignoreEmbedded: true, env: {} })
  })

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn().catch(() => {})
    }
  })

  afterAll(async () => {
    await opened?.close()
  })

  function borrowedCore(): RealtimeProtocolCore {
    return {
      supportsBinaryV2: opened.core.supportsBinaryV2,
      call: opened.core.call.bind(opened.core),
      callBinaryFrame: opened.core.callBinaryFrame.bind(opened.core),
      mergeYrsUpdates: opened.core.mergeYrsUpdates.bind(opened.core),
    }
  }

  test(
    'persists Yjs v1 CRDT updates on shutdown and recovers room snapshots across cold-start backend restarts',
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), 'supacloud-crdt-coldstart-'))
      cleanups.push(() => rm(dataDir, { recursive: true, force: true }))

      // ── Generation 1: Peer A & Peer B collaborate, then server shuts down ──
      const backend1 = await createBackend({
        dataDir,
        realtimeCore: borrowedCore(),
        realtimeCrdtPersistence: { debounceMs: 250, recoverOnStart: true },
        startRuntimeServices: true,
        log: () => {},
      })

      const socketA = new CrdtTestSocket()
      const socketB = new CrdtTestSocket()
      const connA = backend1.realtime.connect(socketA, { vsn: '2.0.0' })
      const connB = backend1.realtime.connect(socketB, { vsn: '2.0.0' })

      connA.onMessage(
        JSON.stringify([
          '1',
          'j-a',
          'realtime:doc-collab',
          'phx_join',
          { config: { crdt: { enabled: true }, broadcast: { self: false } } },
        ])
      )
      connB.onMessage(
        JSON.stringify([
          '1',
          'j-b',
          'realtime:doc-collab',
          'phx_join',
          { config: { crdt: { enabled: true }, broadcast: { self: false } } },
        ])
      )
      expect((await socketA.waitForReply('j-a')).payload['status']).toBe('ok')
      expect((await socketB.waitForReply('j-b')).payload['status']).toBe('ok')

      connA.onMessage(
        encodeBinaryPush('realtime:doc-collab', 'yjs_update', buildYjsV1Insert(1, 'Alpha;'))
      )
      connB.onMessage(
        encodeBinaryPush('realtime:doc-collab', 'yjs_update', buildYjsV1Insert(2, 'Beta;'))
      )

      // Close immediately BEFORE the 250 ms debounce expires: realtime.stop()
      // must drain pending CRDT snapshots into PostgreSQL before PGlite closes!
      await backend1.close()

      // ── Generation 2: Cold-start brand-new backend on the same PGlite dataDir ──
      const backend2 = await createBackend({
        dataDir,
        realtimeCore: borrowedCore(),
        realtimeCrdtPersistence: { debounceMs: 10, recoverOnStart: true },
        startRuntimeServices: true,
        log: () => {},
      })
      cleanups.push(() => backend2.close())

      // Eager boot recovery populated memory during createBackend -> realtime.start()
      expect(backend2.realtime.listCrdtTopics()).toEqual(['realtime:doc-collab'])
      const recovered = backend2.realtime.getCrdtSnapshot('realtime:doc-collab')
      expect(recovered).not.toBeNull()
      expect(utf8Decoder.decode(recovered!)).toContain('Alpha;')
      expect(utf8Decoder.decode(recovered!)).toContain('Beta;')

      const persistedGen1 = await backend2.realtime.getPersistedCrdtSnapshot('realtime:doc-collab')
      expect(persistedGen1).not.toBeNull()
      expect(persistedGen1!.revision).toBe(1)
      expect(persistedGen1!.byteLength).toBe(recovered!.byteLength)

      // Peer C joins after restart, receives compacted crdt_state, and appends Gamma;
      const socketC = new CrdtTestSocket()
      const connC = backend2.realtime.connect(socketC, { vsn: '2.0.0' })
      connC.onMessage(
        JSON.stringify([
          '1',
          'j-c',
          'realtime:doc-collab',
          'phx_join',
          { config: { crdt: { enabled: true }, broadcast: { self: false } } },
        ])
      )
      expect((await socketC.waitForReply('j-c')).payload['status']).toBe('ok')
      const stateFrame = await socketC.waitForBinaryEvent('crdt_state')
      expect(stateFrame.kind).toBe(4)
      expect(stateFrame.topic).toBe('realtime:doc-collab')
      expect(utf8Decoder.decode(stateFrame.payload)).toContain('Alpha;')
      expect(utf8Decoder.decode(stateFrame.payload)).toContain('Beta;')

      connC.onMessage(
        encodeBinaryPush('realtime:doc-collab', 'yjs_update', buildYjsV1Insert(3, 'Gamma;'))
      )
      await backend2.realtime.flushCrdtSnapshots()

      const persistedGen2 = await backend2.realtime.getPersistedCrdtSnapshot('realtime:doc-collab')
      expect(persistedGen2).not.toBeNull()
      expect(persistedGen2!.revision).toBe(2)
      const gen2Text = utf8Decoder.decode(persistedGen2!.snapshot)
      expect(gen2Text).toContain('Alpha;')
      expect(gen2Text).toContain('Beta;')
      expect(gen2Text).toContain('Gamma;')
    },
    90_000
  )

  test(
    'supports lazy on-join hydration, gates private CRDT replay behind RLS, and merges unhydrated cold writes conflict-free',
    async () => {
      const backend = await createBackend({
        startRuntimeServices: false,
        log: () => {},
      })
      cleanups.push(() => backend.close())

      // Seed two persisted CRDT documents into PostgreSQL
      const seeder = new RealtimeEngine(backend.db, backend.jwtSecret, undefined, {
        core: borrowedCore(),
        crdtPersistence: { debounceMs: 0, recoverOnStart: false },
      })
      seeder.applyCrdtUpdate('realtime:lazy-private', buildYjsV1Insert(11, 'SecretSeed;'))
      seeder.applyCrdtUpdate('realtime:cold-merge', buildYjsV1Insert(12, 'PersistedBase;'))
      await seeder.flushCrdtSnapshots()
      await seeder.stop()

      // Cold engine without start() (memory is empty!)
      const coldEngine = new RealtimeEngine(backend.db, backend.jwtSecret, undefined, {
        core: borrowedCore(),
        crdtPersistence: { debounceMs: 0, recoverOnStart: false },
      })
      cleanups.push(() => coldEngine.stop())
      expect(coldEngine.listCrdtTopics()).toEqual([])

      // 1. Unauthorized private-channel join must NOT leak crdt_state
      const deniedSocket = new CrdtTestSocket()
      const deniedConn = coldEngine.connect(deniedSocket, { vsn: '1.0.0' })
      deniedConn.onMessage(
        JSON.stringify({
          topic: 'realtime:lazy-private',
          event: 'phx_join',
          ref: 'p-deny',
          payload: { config: { private: true, crdt: { enabled: true } } },
        })
      )
      const denyReply = await deniedSocket.waitForReply('p-deny')
      expect(denyReply.payload['status']).toBe('error')
      expect(deniedSocket.binaryFrames).toHaveLength(0)

      // Grant SELECT RLS policy on realtime.messages -> authorized join lazily hydrates & replays crdt_state
      await backend.db.exec(`
        create policy crdt_private_read on realtime.messages
          for select to anon using (realtime.topic() = 'lazy-private');
      `)
      const allowedSocket = new CrdtTestSocket()
      const allowedConn = coldEngine.connect(allowedSocket, { vsn: '1.0.0' })
      allowedConn.onMessage(
        JSON.stringify({
          topic: 'realtime:lazy-private',
          event: 'phx_join',
          ref: 'p-ok',
          payload: { config: { private: true, crdt: { enabled: true } } },
        })
      )
      expect((await allowedSocket.waitForReply('p-ok')).payload['status']).toBe('ok')
      const replayed = await allowedSocket.waitForBinaryEvent('crdt_state')
      expect(utf8Decoder.decode(replayed.payload)).toContain('SecretSeed;')

      // 2. Unhydrated cold write merges with existing PostgreSQL snapshot via Yrs instead of clobbering!
      expect(coldEngine.getCrdtSnapshot('realtime:cold-merge')).toBeNull()
      coldEngine.applyCrdtUpdate('realtime:cold-merge', buildYjsV1Insert(25, 'ColdDelta;'))
      await coldEngine.flushCrdtSnapshots()

      const mergedRow = await coldEngine.getPersistedCrdtSnapshot('realtime:cold-merge')
      expect(mergedRow).not.toBeNull()
      expect(mergedRow!.revision).toBe(2)
      const mergedText = utf8Decoder.decode(mergedRow!.snapshot)
      expect(mergedText).toContain('PersistedBase;')
      expect(mergedText).toContain('ColdDelta;')
      expect(utf8Decoder.decode(coldEngine.getCrdtSnapshot('realtime:cold-merge')!)).toBe(mergedText)
    },
    90_000
  )
})
