import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  openRealtimeCore,
  type OpenedRealtimeCore,
} from '../src/runtime/realtime/core-asset.js'
import {
  packYrsUpdates,
  REALTIME_CORE_ABI_VERSION,
  realtimeCoreLibraryName,
  type CoreResponse,
} from '../src/runtime/realtime/core-ffi.js'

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
  ref = '9',
  joinRef = '1'
): Uint8Array {
  const joinBytes = utf8Encoder.encode(joinRef)
  const refBytes = utf8Encoder.encode(ref)
  const topicBytes = utf8Encoder.encode(topic)
  const eventBytes = utf8Encoder.encode(event)
  const payloadBytes = utf8Encoder.encode(JSON.stringify(payload))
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
  out[6] = 1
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

describeNative('realtime core FFI (ABI v1 + Binary FFI v2)', () => {
  let opened: OpenedRealtimeCore

  beforeAll(async () => {
    opened = await openRealtimeCore({
      path: libraryPath,
      ignoreEmbedded: true,
      env: {},
    })
  })

  afterAll(async () => {
    await opened?.close()
  })

  const call = (request: Parameters<OpenedRealtimeCore['core']['call']>[0]): CoreResponse =>
    opened.core.call(request)

  test('reports the ABI version and Binary FFI v2 capability', () => {
    expect(opened.core.abiVersion).toBe(REALTIME_CORE_ABI_VERSION)
    expect(opened.core.supportsBinaryV2).toBe(true)
  })

  test('answers heartbeat frames', () => {
    const out = call({
      op: 'frame',
      connection_id: 'c1',
      frame: ['1', '1', 'phoenix', 'heartbeat', {}],
    })
    expect(out.errors).toEqual([])
    expect(out.frames).toHaveLength(1)
    expect(out.frames[0]!.connection_id).toBe('c1')
    const frame = out.frames[0]!.frame as unknown[]
    expect(frame[3]).toBe('phx_reply')
    expect((frame[4] as { status: string }).status).toBe('ok')
  })

  test('joins a public channel and delivers matching CDC events', () => {
    const joined = call({
      op: 'frame',
      connection_id: 'c2',
      frame: [
        '1',
        '2',
        'realtime:room',
        'phx_join',
        {
          config: {
            postgres_changes: [
              {
                event: 'INSERT',
                schema: 'public',
                table: 'todos',
                filter: 'done=eq.false',
              },
            ],
          },
        },
      ],
    })
    expect(joined.errors).toEqual([])
    const reply = joined.frames[0]!.frame as unknown[]
    expect((reply[4] as { status: string }).status).toBe('ok')

    const delivered = call({
      op: 'cdc',
      event: {
        schema: 'public',
        table: 'todos',
        type: 'INSERT',
        record: { id: 1, done: false },
      },
    })
    expect(delivered.frames).toHaveLength(1)

    const filtered = call({
      op: 'cdc',
      event: {
        schema: 'public',
        table: 'todos',
        type: 'INSERT',
        record: { id: 2, done: true },
      },
    })
    expect(filtered.frames).toHaveLength(0)
  })

  test('private joins ask the host for RLS authorization', () => {
    const joined = call({
      op: 'frame',
      connection_id: 'c3',
      frame: [
        '1',
        '3',
        'realtime:secret',
        'phx_join',
        { config: { private: true } },
      ],
    })
    expect(joined.frames).toHaveLength(0)
    expect(joined.effects).toHaveLength(1)
    const effect = joined.effects[0]!
    expect(effect.type).toBe('authorize')
    if (effect.type !== 'authorize') throw new Error('unreachable')

    const denied = call({
      op: 'authorize_result',
      connection_id: 'c3',
      request_id: effect.request_id,
      read: false,
      write: false,
    })
    const reply = denied.frames[0]!.frame as unknown[]
    expect((reply[4] as { status: string }).status).toBe('error')
    expect((reply[4] as { response: { reason: string } }).response.reason).toBe(
      'Unauthorized'
    )
  })

  test('handles raw Phoenix v2 binary broadcast push over sc_realtime_core_handle_binary_v2', () => {
    call({
      op: 'frame',
      connection_id: 'bin-sender',
      frame: {
        join_ref: '1',
        ref: '1',
        topic: 'realtime:bin-v2',
        event: 'phx_join',
        payload: { config: { broadcast: { self: false, ack: true } } },
      },
    })
    call({
      op: 'frame',
      connection_id: 'bin-receiver',
      frame: ['1', '1', 'realtime:bin-v2', 'phx_join', { config: {} }],
    })

    const out = opened.core.callBinaryFrame(
      'bin-sender',
      encodeBinaryPush('realtime:bin-v2', 'cursor', { x: 7, y: 19 }, '42', '1')
    )
    expect(out.errors).toEqual([])
    expect(out.frames).toHaveLength(2)

    const receiverFrame = out.frames.find((f) => f.connection_id === 'bin-receiver')
    expect(Array.isArray(receiverFrame?.frame)).toBe(true)
    const rxArr = receiverFrame!.frame as unknown[]
    expect(rxArr[3]).toBe('broadcast')
    expect((rxArr[4] as { payload: { x: number; y: number } }).payload).toEqual({ x: 7, y: 19 })

    // Sender negotiated V1 object serializer; binary push must preserve V1 for the ack reply
    const senderAck = out.frames.find((f) => f.connection_id === 'bin-sender')
    expect(Array.isArray(senderAck?.frame)).toBe(false)
    expect((senderAck!.frame as { event: string; ref: string }).event).toBe('phx_reply')
    expect((senderAck!.frame as { event: string; ref: string }).ref).toBe('42')

    call({ op: 'disconnect', connection_id: 'bin-sender' })
    call({ op: 'disconnect', connection_id: 'bin-receiver' })
  })

  test('merges and compacts Yjs v1 CRDT updates directly via sc_realtime_core_yrs_merge_v2', () => {
    const u1 = buildYjsV1Insert(11, 'RustBinary')
    const u2 = buildYjsV1Insert(22, 'FFIv2')
    const merged = opened.core.mergeYrsUpdates([u1, u2])
    expect(merged.byteLength).toBeGreaterThan(2)
    const decodedAscii = utf8Decoder.decode(merged)
    expect(decodedAscii).toContain('RustBinary')
    expect(decodedAscii).toContain('FFIv2')

    // Re-merging an already compacted state with duplicates is idempotent
    const remerged = opened.core.mergeYrsUpdates([merged, u1, u2])
    expect(Array.from(remerged)).toEqual(Array.from(merged))

    // Empty packed buffer produces minimal empty Yjs v1 state [0, 0]
    expect(Array.from(opened.core.mergeYrsUpdates([]))).toEqual([0, 0])

    // Truncated packed stream surfaces clean error without crashing
    const truncated = packYrsUpdates([u1]).subarray(0, 6)
    expect(() => opened.core.mergePackedYrsUpdates(truncated)).toThrow(/truncated/)
  })

  test('disconnects release channel state', () => {
    const out = call({ op: 'disconnect', connection_id: 'c2' })
    expect(out.errors).toEqual([])
  })
})
