import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { RealtimeEngine, type RealtimeSocketLike } from '../src/runtime/realtime/engine.js'
import type { OpenedRealtimeCore } from '../src/runtime/realtime/core-asset.js'
import { openRealtimeCore } from '../src/runtime/realtime/core-asset.js'
import { realtimeCoreLibraryName } from '../src/runtime/realtime/core-ffi.js'
import type { Database } from '../src/runtime/db/database.js'

const packageDir = resolve(import.meta.dir, '..')
const libraryName = realtimeCoreLibraryName()
const libraryPath = [
  join(packageDir, '..', '..', 'crates', 'target', 'debug', libraryName),
  join(packageDir, '..', '..', 'crates', 'target', 'release', libraryName),
  join(packageDir, '..', '..', 'crates', 'realtime-core', 'target', 'debug', libraryName),
  join(packageDir, '..', '..', 'crates', 'realtime-core', 'target', 'release', libraryName),
  join(packageDir, '..', '..', 'crates', 'target', 'release', libraryName),
  join(packageDir, '..', '..', 'crates', 'target', 'debug', libraryName),
  join(packageDir, 'dist', 'native', libraryName),
].find((candidate) => existsSync(candidate))

const describeNative = libraryPath ? describe : describe.skip

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

function encodeBinaryPush(
  topic: string,
  event: string,
  payload: unknown,
  encoding: 0 | 1 = 1,
  ref = '9',
  joinRef = '1'
): Uint8Array {
  const joinBytes = utf8Encoder.encode(joinRef)
  const refBytes = utf8Encoder.encode(ref)
  const topicBytes = utf8Encoder.encode(topic)
  const eventBytes = utf8Encoder.encode(event)
  const payloadBytes =
    payload instanceof Uint8Array ? payload : utf8Encoder.encode(JSON.stringify(payload))
  const out = new Uint8Array(
    7 +
      joinBytes.byteLength +
      refBytes.byteLength +
      topicBytes.byteLength +
      eventBytes.byteLength +
      payloadBytes.byteLength
  )
  out[0] = 3
  out[1] = joinBytes.byteLength
  out[2] = refBytes.byteLength
  out[3] = topicBytes.byteLength
  out[4] = eventBytes.byteLength
  out[5] = 0
  out[6] = encoding
  let offset = 7
  for (const part of [joinBytes, refBytes, topicBytes, eventBytes, payloadBytes]) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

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

interface Decoded {
  topic: string
  event: string
  payload: Record<string, unknown>
  ref?: string | null
  join_ref?: string | null
}

class TestSocket implements RealtimeSocketLike {
  sent: unknown[] = []
  closed = false
  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === 'string' ? JSON.parse(data) : data)
  }
  close(): void {
    this.closed = true
  }
  events(event: string): Decoded[] {
    return this.sent.filter(
      (message): message is Decoded =>
        message !== null &&
        typeof message === 'object' &&
        !Array.isArray(message) &&
        !(message instanceof Uint8Array) &&
        (message as Decoded).event === event
    )
  }
  binaryFrames(): Uint8Array[] {
    return this.sent.filter((message): message is Uint8Array => message instanceof Uint8Array)
  }
}

function fakeDatabase(overrides: Record<string, unknown> = {}): Database {
  return {
    engine: { minimalBootstrap: true },
    ensureCdcTrigger: async () => {},
    getSchemaInfo: async () => ({
      tables: new Map([
        [
          'todos',
          {
            columns: [
              { name: 'id', udtName: 'int4' },
              { name: 'done', udtName: 'bool' },
            ],
            primaryKey: ['id'],
          },
        ],
      ]),
    }),
    getRlsTables: async () => new Set<string>(),
    ...overrides,
  } as unknown as Database
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

describeNative('RealtimeEngine with the Rust core', () => {
  let opened: OpenedRealtimeCore
  let engine: RealtimeEngine

  beforeAll(async () => {
    opened = await openRealtimeCore({ path: libraryPath, ignoreEmbedded: true, env: {} })
    engine = new RealtimeEngine(fakeDatabase(), undefined, undefined, { core: opened.core })
  })

  afterAll(async () => {
    await engine?.stop()
    await opened?.close()
  })

  test('handles heartbeat through the core', async () => {
    const socket = new TestSocket()
    const { onMessage } = engine.connect(socket, { vsn: '2.0.0' })
    onMessage(JSON.stringify([null, '1', 'phoenix', 'heartbeat', {}]))
    await flush()
    expect(socket.sent[0]).toEqual([
      null,
      '1',
      'phoenix',
      'phx_reply',
      { status: 'ok', response: {} },
    ])
  })

  test('joins, advertises bindings and emits the readiness signal', async () => {
    const socket = new TestSocket()
    const { onMessage } = engine.connect(socket, { vsn: '1.0.0' })
    onMessage(
      JSON.stringify({
        join_ref: '1',
        ref: '2',
        topic: 'realtime:room',
        event: 'phx_join',
        payload: {
          config: {
            postgres_changes: [
              { event: 'INSERT', schema: 'public', table: 'todos', filter: 'done=eq.false' },
            ],
          },
        },
      })
    )
    await flush()

    const reply = socket.events('phx_reply')[0]!
    expect(reply.payload.status).toBe('ok')
    const changes = (reply.payload.response as { postgres_changes: { id: number }[] }).postgres_changes
    expect(changes).toHaveLength(1)
    expect(socket.events('presence_state')).toHaveLength(1)
    const system = socket.events('system')[0]!
    expect((system.payload as { extension: string }).extension).toBe('postgres_changes')
  })

  test('filters CDC events and keeps column metadata', async () => {
    const socket = new TestSocket()
    const { onMessage } = engine.connect(socket, { vsn: '1.0.0' })
    onMessage(
      JSON.stringify({
        topic: 'realtime:cdc',
        event: 'phx_join',
        payload: {
          config: {
            postgres_changes: [
              { event: 'INSERT', schema: 'public', table: 'todos', filter: 'done=eq.false' },
            ],
          },
        },
        ref: '1',
      })
    )
    await flush()

    const dispatch = (engine as unknown as { dispatchCdc: (event: unknown) => Promise<void> }).dispatchCdc.bind(engine)
    await dispatch({
      schema: 'public',
      table: 'todos',
      type: 'INSERT',
      commit_timestamp: '2026-01-01T00:00:00Z',
      record: { id: 1, done: false },
      old_record: null,
    })
    await flush()

    const changes = socket.events('postgres_changes')
    expect(changes).toHaveLength(1)
    const data = changes[0]!.payload.data as {
      eventType: string
      columns: { name: string }[]
      record: { id: number }
    }
    expect(data.eventType).toBe('INSERT')
    expect(data.columns.map((column) => column.name)).toEqual(['id', 'done'])
    expect(data.record.id).toBe(1)

    const before = socket.events('postgres_changes').length
    await dispatch({
      schema: 'public',
      table: 'todos',
      type: 'INSERT',
      commit_timestamp: '2026-01-01T00:00:01Z',
      record: { id: 2, done: true },
      old_record: null,
    })
    await flush()
    expect(socket.events('postgres_changes')).toHaveLength(before)
  })

  test('fans out broadcasts without echoing the sender by default', async () => {
    const sender = new TestSocket()
    const receiver = new TestSocket()
    const a = engine.connect(sender)
    const b = engine.connect(receiver)
    for (const { onMessage } of [a, b]) {
      onMessage(
        JSON.stringify({
          topic: 'realtime:chat',
          event: 'phx_join',
          payload: { config: { broadcast: { self: false } } },
          ref: '1',
        })
      )
    }
    await flush()
    a.onMessage(
      JSON.stringify({
        topic: 'realtime:chat',
        event: 'broadcast',
        payload: { type: 'broadcast', event: 'cursor', payload: { x: 1 } },
        ref: '2',
      })
    )
    await flush()

    expect(receiver.events('broadcast')).toHaveLength(1)
    expect(sender.events('broadcast')).toHaveLength(0)
    b.onClose()
  })

  test('routes Phoenix v2 binary userBroadcastPush through sc_realtime_core_handle_binary_v2 and stages >=16 KiB payloads', async () => {
    const binaryFrameLengths: number[] = []
    const isolated = new RealtimeEngine(fakeDatabase(), undefined, undefined, {
      core: {
        call: (request) => opened.core.call(request),
        callBinaryFrame: (connectionId, frame) => {
          binaryFrameLengths.push(frame.byteLength)
          return opened.core.callBinaryFrame(connectionId, frame)
        },
        mergeYrsUpdates: (updates) => opened.core.mergeYrsUpdates(updates),
        close: () => {},
      },
    })
    const sender = new TestSocket()
    const receiver = new TestSocket()
    const a = isolated.connect(sender, { vsn: '1.0.0' })
    const b = isolated.connect(receiver, { vsn: '1.0.0' })
    for (const { onMessage } of [a, b]) {
      onMessage(
        JSON.stringify({
          join_ref: '1',
          ref: '1',
          topic: 'realtime:bin-fast',
          event: 'phx_join',
          payload: { config: { broadcast: { self: false, ack: true } } },
        })
      )
    }
    await flush()

    // 1. Small binary JSON push (<16 KiB) crosses callBinaryFrame zero-copy
    const smallPush = encodeBinaryPush('realtime:bin-fast', 'cursor', { dx: 12 }, 1, '7')
    a.onMessage(smallPush)
    await flush()
    expect(binaryFrameLengths).toHaveLength(1)
    expect(binaryFrameLengths[0]).toBe(smallPush.byteLength)
    expect(receiver.events('broadcast')[0]?.payload.payload).toEqual({ dx: 12 })

    // 2. Large binary JSON push (>=16 KiB) stages payload on Bun heap and sends only marker over callBinaryFrame
    const largeBlob = 'z'.repeat(32 * 1024)
    const largePush = encodeBinaryPush('realtime:bin-fast', 'snapshot', { largeBlob }, 1, '8')
    a.onMessage(largePush)
    await flush()
    expect(binaryFrameLengths).toHaveLength(2)
    expect(binaryFrameLengths[1]!).toBeLessThan(256)
    expect(receiver.events('broadcast')[1]?.payload.payload).toEqual({ largeBlob })

    await isolated.stop()
  })

  test('compacts CRDT channel Yjs v1 binary updates via sc_realtime_core_yrs_merge_v2 and replays snapshot to late joiners', async () => {
    const isolated = new RealtimeEngine(fakeDatabase(), undefined, undefined, {
      core: opened.core,
    })
    const peerA = new TestSocket()
    const peerB = new TestSocket()
    const a = isolated.connect(peerA, { vsn: '2.0.0' })
    const b = isolated.connect(peerB, { vsn: '2.0.0' })
    for (const { onMessage } of [a, b]) {
      onMessage(
        JSON.stringify([
          '1',
          '1',
          'realtime:doc-1',
          'phx_join',
          { config: { crdt: { enabled: true }, broadcast: { self: false } } },
        ])
      )
    }
    await flush()

    a.onMessage(encodeBinaryPush('realtime:doc-1', 'yjs_update', buildYjsV1Insert(1, 'Alpha;'), 0))
    b.onMessage(encodeBinaryPush('realtime:doc-1', 'yjs_update', buildYjsV1Insert(2, 'Beta;'), 0))
    await flush()

    const snapshot = isolated.getCrdtSnapshot('realtime:doc-1')
    expect(snapshot).not.toBeNull()
    const snapshotText = utf8Decoder.decode(snapshot!)
    expect(snapshotText).toContain('Alpha;')
    expect(snapshotText).toContain('Beta;')

    // Late joiner receives the single compacted crdt_state binary frame on join
    const latePeer = new TestSocket()
    const c = isolated.connect(latePeer, { vsn: '2.0.0' })
    c.onMessage(
      JSON.stringify([
        '1',
        '1',
        'realtime:doc-1',
        'phx_join',
        { config: { crdt: { enabled: true } } },
      ])
    )
    await flush()
    const binaries = latePeer.binaryFrames()
    expect(binaries).toHaveLength(1)
    expect(binaries[0]![0]).toBe(4) // Phoenix binary userBroadcast frame
    expect(utf8Decoder.decode(binaries[0]!)).toContain('Alpha;')
    expect(utf8Decoder.decode(binaries[0]!)).toContain('Beta;')

    await isolated.stop()
  })

  test('denies private channels when RLS rejects the subscriber', async () => {
    const db = fakeDatabase({
      engine: {
        minimalBootstrap: false,
        transaction: async () => {
          throw { __authz: { read: false, write: false } }
        },
      },
    })
    const isolated = new RealtimeEngine(db, undefined, undefined, { core: opened.core })
    const socket = new TestSocket()
    const { onMessage } = isolated.connect(socket)
    onMessage(
      JSON.stringify({
        topic: 'realtime:secret',
        event: 'phx_join',
        payload: { config: { private: true } },
        ref: '1',
      })
    )
    await flush()
    await flush()

    const reply = socket.events('phx_reply')[0]!
    expect(reply.payload.status).toBe('error')
    expect((reply.payload.response as { reason: string }).reason).toContain('permissions')
    await isolated.stop()
  })

  test('keeps a large broadcast payload out of the core request', async () => {
    const requests: unknown[] = []
    const isolated = new RealtimeEngine(fakeDatabase(), undefined, undefined, {
      core: {
        call: (request) => {
          requests.push(request)
          return opened.core.call(request)
        },
        close: () => {},
      },
    })
    const sockets = Array.from({ length: 3 }, () => new TestSocket())
    const handlers = sockets.map((socket) => isolated.connect(socket, { vsn: '1.0.0' }))
    for (const handler of handlers) {
      handler.onMessage(
        JSON.stringify({
          join_ref: '1',
          ref: '1',
          topic: 'realtime:room',
          event: 'phx_join',
          payload: { config: { broadcast: { self: false } } },
        })
      )
    }
    await flush()

    const blob = 'x'.repeat(64 * 1024)
    handlers[0]!.onMessage(
      JSON.stringify({
        join_ref: '1',
        ref: '2',
        topic: 'realtime:room',
        event: 'broadcast',
        payload: { type: 'broadcast', event: 'm', payload: { blob } },
      })
    )
    await flush()

    const request = JSON.stringify(requests.at(-1))
    expect(request).toContain('sc_payload_ref')
    expect(request).not.toContain(blob)
    for (const socket of sockets.slice(1)) {
      expect(socket.events('broadcast')[0]?.payload.payload).toEqual({ blob })
    }
    await isolated.stop()
  })

  test('keeps a large CDC record out of the core response', async () => {
    const requests: unknown[] = []
    const responses: unknown[] = []
    const isolated = new RealtimeEngine(fakeDatabase(), undefined, undefined, {
      core: {
        call: (request) => {
          requests.push(request)
          const response = opened.core.call(request)
          responses.push(response)
          return response
        },
        close: () => {},
      },
    })
    const socket = new TestSocket()
    const { onMessage } = isolated.connect(socket, { vsn: '1.0.0' })
    onMessage(
      JSON.stringify({
        topic: 'realtime:cdc',
        event: 'phx_join',
        ref: '1',
        payload: {
          config: { postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'todos' }] },
        },
      })
    )
    await flush()

    const blob = 'x'.repeat(64 * 1024)
    const dispatch = (isolated as unknown as { dispatchCdc: (event: unknown) => Promise<void> }).dispatchCdc.bind(
      isolated
    )
    await dispatch({
      schema: 'public',
      table: 'todos',
      type: 'INSERT',
      commit_timestamp: '2026-01-01T00:00:00Z',
      record: { id: 1, done: false, blob },
      old_record: null,
    })
    await flush()

    expect(JSON.stringify(requests.at(-1))).toContain('record_ref')
    const response = JSON.stringify(responses.at(-1))
    expect(response).toContain('sc_payload_ref')
    expect(response).not.toContain(blob)

    const data = socket.events('postgres_changes')[0]?.payload.data as { record: { blob: string } }
    expect(data.record.blob).toBe(blob)
    await isolated.stop()
  })

  test('ownsCore releases the core on stop', async () => {
    let closed = 0
    const isolated = new RealtimeEngine(fakeDatabase(), undefined, undefined, {
      core: {
        call: () => ({ frames: [], effects: [], errors: [] }),
        close: () => {
          closed += 1
        },
      },
      ownsCore: true,
    })
    await isolated.stop()
    expect(closed).toBe(1)
  })

  test('a borrowed core is not released by the engine', async () => {
    let closed = 0
    const isolated = new RealtimeEngine(fakeDatabase(), undefined, undefined, {
      core: {
        call: () => ({ frames: [], effects: [], errors: [] }),
        close: () => {
          closed += 1
        },
      },
    })
    await isolated.stop()
    expect(closed).toBe(0)
  })
})
