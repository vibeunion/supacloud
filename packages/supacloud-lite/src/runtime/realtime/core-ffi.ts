/**
 * `bun:ffi` binding for the embeddable SupaCloud Realtime core.
 *
 * The core is a small `cdylib` that owns the Phoenix protocol state machine
 * (frame codec, `postgres_changes` matching, presence bookkeeping and
 * channel/broadcast transitions), ABI v2 binary fast paths:
 * - `sc_realtime_core_handle_binary_v2`: direct Phoenix v2 binary `userBroadcastPush`
 *   (`[0x03, ...]`) ingestion without caller-side JSON stringification.
 * - `sc_realtime_core_yrs_merge_v2`: zero-JSON, zero-Base64 conflict-free Yjs v1
 *   CRDT update merging and compaction powered by `yrs`.
 * - `sc_realtime_core_shape_*`: synchronous Local-First Shape ring-buffer, WAL LSN
 *   cutover alignment, cursor codec, and per-subscriber RLS ownership-transfer
 *   synthetic `delete` eviction state machine shared with `crates/realtime-gateway`.
 */
import { dlopen, FFIType, ptr, toArrayBuffer, type Pointer } from 'bun:ffi'

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

/** A frame the host must serialize and send to one client socket. */
export interface CoreFrame {
  connection_id: string
  frame: unknown
}

/**
 * Marker the host puts in place of a payload it keeps on its own heap.
 *
 * The core treats payloads as opaque, so a large broadcast payload never has
 * to cross the FFI boundary: the host sends `{ [CORE_PAYLOAD_REF_KEY]: id }`,
 * the core echoes that marker back inside every frame, and the host splices the
 * real JSON text in while writing each socket. Without this, fan-out to N
 * subscribers serializes and parses N copies of the payload.
 */
export const CORE_PAYLOAD_REF_KEY = '\u0000sc_payload_ref'

/** Build the marker the core echoes back for a host-owned payload. */
export function corePayloadRef(id: string): Record<string, string> {
  return { [CORE_PAYLOAD_REF_KEY]: id }
}

/**
 * Pack multiple raw Yjs v1 binary updates into the length-prefixed ABI v2 stream
 * (`[u32_le_len][yjs_v1_update_bytes]...`) consumed by `sc_realtime_core_yrs_merge_v2`.
 */
export function packYrsUpdates(updates: readonly Uint8Array[]): Uint8Array {
  let totalBytes = 0
  for (const update of updates) {
    totalBytes += 4 + update.byteLength
  }
  const packed = new Uint8Array(totalBytes)
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
  let offset = 0
  for (const update of updates) {
    view.setUint32(offset, update.byteLength, true)
    offset += 4
    packed.set(update, offset)
    offset += update.byteLength
  }
  return packed
}

/** Work the Bun host must perform because it owns the database. */
export type CoreEffect =
  | {
      type: 'authorize'
      request_id: string
      connection_id: string
      topic: string
      join_ref: string | null
    }
  | {
      type: 'broadcast'
      topic: string
      event: string
      payload: unknown
      private: boolean
    }

/** Response envelope returned by `sc_realtime_core_handle` and `sc_realtime_core_handle_binary_v2`. */
export interface CoreResponse {
  frames: CoreFrame[]
  effects: CoreEffect[]
  errors: string[]
}

/** Commands accepted by the core. */
export type CoreRequest =
  | { op: 'frame'; connection_id: string; frame: unknown }
  | {
      op: 'authorize_result'
      connection_id: string
      request_id: string
      read: boolean
      write: boolean
      /** Optional denial reason surfaced to the client. */
      reason?: string
    }
  | {
      op: 'authorize'
      connection_id: string
      topic: string
      write: boolean
    }
  | {
      op: 'cdc'
      event: Record<string, unknown>
      /**
       * Host-side payload ids for `event.record` / `event.old_record`. The core
       * still matches bindings against the real values but emits these markers
       * in the frames, so the host can splice the bytes back in itself.
       */
      record_ref?: string
      old_record_ref?: string
    }
  | { op: 'presence_state'; connection_id: string; topic: string }
  | { op: 'disconnect'; connection_id: string }

/** Canonical Shape change event exchanged across `sc_realtime_core_shape_handle`. */
export interface ShapeCoreChangeEvent {
  offset: number
  op: 'insert' | 'update' | 'upsert' | 'delete'
  key: string
  record: Record<string, unknown>
  ts_ms: number
}

/** Emitted Shape delta produced by `op: "ingest_cdc"` across matching Shapes. */
export interface ShapeCoreEmittedDelta {
  tenant_id: string
  shape_key: string
  event: ShapeCoreChangeEvent
  latest_offset: number
  next_assign_offset: number
  min_retained_offset: number
  known_keys?: string[]
}

/** JSON commands accepted by `sc_realtime_core_shape_handle`. */
export type ShapeCoreRequest =
  | {
      op: 'register_shape'
      tenant_id: string
      shape_key: string
      schema: string
      table: string
      where_eq: Record<string, unknown>
      columns: string[]
      max_buffer: number
      hydrate?: boolean
      initial_latest_offset?: number
      initial_events?: ShapeCoreChangeEvent[]
      initial_known_keys?: string[]
    }
  | {
      op: 'delete_shape'
      tenant_id: string
      shape_key: string
    }
  | {
      op: 'seed_known_keys'
      tenant_id: string
      shape_key: string
      keys: string[]
    }
  | {
      op: 'ingest_delta'
      tenant_id: string
      shape_key: string
      delta_op: 'insert' | 'update' | 'upsert' | 'delete'
      key: string
      record: Record<string, unknown>
      ts_ms: number
      lsn?: string
      explicit_offset?: number
    }
  | {
      op: 'ingest_cdc'
      tenant_id?: string
      shape_key?: string
      schema: string
      table: string
      cdc_type: 'INSERT' | 'UPDATE' | 'DELETE'
      new_key?: string | null
      old_key?: string | null
      new_record?: Record<string, unknown> | null
      old_record?: Record<string, unknown> | null
      pk_columns?: string[]
      ts_ms: number
      lsn?: string
      loose_scalars?: boolean
      include_known_keys?: boolean
    }
  | {
      op: 'pull_window'
      tenant_id: string
      shape_key: string
      since_offset: number
      limit: number
    }
  | {
      op: 'align_snapshot'
      tenant_id: string
      shape_key: string
      pre_snapshot_offset: number
      lsn?: string
      row_keys: string[]
      include_known_keys?: boolean
    }
  | {
      op: 'filter_rls_deltas'
      events: ShapeCoreChangeEvent[]
      allowed_keys: string[]
      visible_keys: string[] | null
      seeded_from_snapshot: boolean
    }
  | {
      op: 'encode_cursor'
      key_tuple?: string[]
      index?: number
      last_key?: string
    }
  | {
      op: 'decode_cursor'
      cursor: string
      indexed?: boolean
    }

/** Decoded JSON response envelope returned by `sc_realtime_core_shape_handle`. */
export interface ShapeCoreResponse {
  ok: boolean
  error?: string
  shape_key?: string
  deleted?: boolean
  known_count?: number
  latest_offset?: number
  next_assign_offset?: number
  min_retained_offset?: number
  buffered_events?: number
  known_keys?: string[]
  event?: ShapeCoreChangeEvent
  emitted?: ShapeCoreEmittedDelta[]
  events?: ShapeCoreChangeEvent[]
  visible_keys?: string[] | null
  cursor?: string
  index?: number
  last_key?: string
  key_tuple?: string[]
  window?: {
    next_offset: number
    min_retained_offset: number
    must_refetch: boolean
    up_to_date: boolean
    changes: ShapeCoreChangeEvent[]
  }
  alignment?: {
    snapshot_offset: number
    next_offset: number
    min_retained_offset: number
    post_events: ShapeCoreChangeEvent[]
  }
}

export interface RealtimeCore {
  /** ABI version reported by the loaded library. */
  readonly abiVersion: number
  /** Whether the loaded library exports the Binary FFI v2 fast-path symbols. */
  readonly supportsBinaryV2: boolean
  /** Whether the loaded library exports the Shape state-machine FFI symbols (`sc_realtime_core_shape_*`). */
  readonly supportsShapeV2: boolean
  /** Execute one JSON command and decode the JSON response. */
  call(request: CoreRequest): CoreResponse
  /**
   * Execute one Shape state-machine command over `sc_realtime_core_shape_handle`
   * when `supportsShapeV2` is true.
   */
  callShape(request: ShapeCoreRequest): ShapeCoreResponse
  /**
   * Execute a raw Phoenix v2 binary `userBroadcastPush` frame (`[0x03, ...]`, JSON encoding=1)
   * directly over `sc_realtime_core_handle_binary_v2` without caller-side JSON stringification.
   */
  callBinaryFrame(connectionId: string, frame: Uint8Array): CoreResponse
  /**
   * Merge and compact multiple Yjs v1 CRDT binary updates into a single minimal
   * Yjs v1 state update over `sc_realtime_core_yrs_merge_v2` (zero JSON / Base64).
   */
  mergeYrsUpdates(updates: readonly Uint8Array[]): Uint8Array
  /**
   * Merge an already-packed `[u32_le_len][yjs_v1_update_bytes]...` byte stream
   * directly over `sc_realtime_core_yrs_merge_v2`.
   */
  mergePackedYrsUpdates(packed: Uint8Array): Uint8Array
  /** Release the native session. Safe to call more than once. */
  close(): void
}

/** Raised when the embedded core cannot be loaded or speaks another ABI. */
export class RealtimeCoreUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RealtimeCoreUnavailableError'
  }
}

export const REALTIME_CORE_ABI_VERSION = 1

const v1Symbols = {
  sc_realtime_core_abi_version: { args: [], returns: FFIType.u32 },
  sc_realtime_core_new: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
  sc_realtime_core_handle: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.u64],
    returns: FFIType.ptr,
  },
  sc_realtime_core_free: { args: [FFIType.ptr], returns: FFIType.void },
  sc_realtime_core_buffer_data: { args: [FFIType.ptr], returns: FFIType.ptr },
  sc_realtime_core_buffer_len: { args: [FFIType.ptr], returns: FFIType.u64 },
  sc_realtime_core_buffer_free: { args: [FFIType.ptr], returns: FFIType.void },
  sc_realtime_core_last_error: { args: [], returns: FFIType.ptr },
} as const

const v2Symbols = {
  ...v1Symbols,
  sc_realtime_core_handle_binary_v2: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.ptr,
  },
  sc_realtime_core_yrs_merge_v2: {
    args: [FFIType.ptr, FFIType.u64],
    returns: FFIType.ptr,
  },
} as const

const shapeV2Symbols = {
  ...v2Symbols,
  sc_realtime_core_shape_new: { args: [], returns: FFIType.ptr },
  sc_realtime_core_shape_handle: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.u64],
    returns: FFIType.ptr,
  },
  sc_realtime_core_shape_free: { args: [FFIType.ptr], returns: FFIType.void },
} as const

/** Platform-specific file name of the core library. */
export function realtimeCoreLibraryName(platform: string = process.platform): string {
  if (platform === 'darwin') return 'libsupacloud_realtime_core.dylib'
  if (platform === 'win32') return 'supacloud_realtime_core.dll'
  return 'libsupacloud_realtime_core.so'
}

/**
 * Hand-written shape of the loaded symbols. Bun's generic `dlopen` inference
 * collapses to `never` for this symbol map, so the boundary is typed here and
 * cast once at the load site.
 */
interface CoreSymbols {
  sc_realtime_core_abi_version(): number
  sc_realtime_core_new(config: Pointer | null, len: number | bigint): Pointer | null
  sc_realtime_core_handle(
    session: Pointer,
    request: Pointer | null,
    len: number | bigint
  ): Pointer | null
  sc_realtime_core_handle_binary_v2?: (
    session: Pointer,
    connId: Pointer | null,
    connIdLen: number | bigint,
    frame: Pointer | null,
    frameLen: number | bigint
  ) => Pointer | null
  sc_realtime_core_yrs_merge_v2?: (
    packed: Pointer | null,
    packedLen: number | bigint
  ) => Pointer | null
  sc_realtime_core_shape_new?: () => Pointer | null
  sc_realtime_core_shape_handle?: (
    engine: Pointer,
    request: Pointer | null,
    len: number | bigint
  ) => Pointer | null
  sc_realtime_core_shape_free?: (engine: Pointer) => void
  sc_realtime_core_free(session: Pointer): void
  sc_realtime_core_buffer_data(buffer: Pointer): Pointer
  sc_realtime_core_buffer_len(buffer: Pointer): number | bigint
  sc_realtime_core_buffer_free(buffer: Pointer): void
  sc_realtime_core_last_error(): Pointer
}

interface LoadedCoreLibrary {
  symbols: CoreSymbols
  close(): void
}

function readOwnedString(ffi: CoreSymbols, pointer: Pointer | null): string {
  if (!pointer) return ''
  const data = ffi.sc_realtime_core_buffer_data(pointer)
  const length = Number(ffi.sc_realtime_core_buffer_len(pointer))
  try {
    if (!data || length === 0) return ''
    return utf8Decoder.decode(new Uint8Array(toArrayBuffer(data, 0, length)))
  } finally {
    ffi.sc_realtime_core_buffer_free(pointer)
  }
}

function readOwnedBytes(ffi: CoreSymbols, pointer: Pointer | null): Uint8Array {
  if (!pointer) return new Uint8Array(0)
  const data = ffi.sc_realtime_core_buffer_data(pointer)
  const length = Number(ffi.sc_realtime_core_buffer_len(pointer))
  try {
    if (!data || length === 0) return new Uint8Array(0)
    // Copy out of Rust-owned memory before freeing the ScBuffer handle.
    return new Uint8Array(toArrayBuffer(data, 0, length)).slice()
  } finally {
    ffi.sc_realtime_core_buffer_free(pointer)
  }
}

function readLastErrorMessage(ffi: CoreSymbols): string {
  const raw = readOwnedString(ffi, ffi.sc_realtime_core_last_error())
  if (!raw) return 'unknown error'
  try {
    const parsed = JSON.parse(raw) as unknown
    return typeof parsed === 'string' && parsed.length > 0 ? parsed : raw
  } catch {
    return raw
  }
}

function decodeCoreResponse(ffi: CoreSymbols, reply: Pointer | null): CoreResponse {
  if (!reply) {
    throw new Error(`realtime core rejected request: ${readLastErrorMessage(ffi)}`)
  }
  const json = readOwnedString(ffi, reply)
  const decoded = JSON.parse(json) as CoreResponse
  return {
    frames: Array.isArray(decoded.frames) ? decoded.frames : [],
    effects: Array.isArray(decoded.effects) ? decoded.effects : [],
    errors: Array.isArray(decoded.errors) ? decoded.errors : [],
  }
}

/**
 * Load the core from an explicit path.
 *
 * Probes Shape + Binary FFI v2 symbols (`sc_realtime_core_shape_*`,
 * `sc_realtime_core_handle_binary_v2`, `sc_realtime_core_yrs_merge_v2`) first
 * and gracefully degrades to Binary v2 or ABI v1 only if an older prebuilt
 * library without newer exports is explicitly supplied.
 */
export function loadRealtimeCore(path: string): RealtimeCore {
  let library: LoadedCoreLibrary
  let supportsBinaryV2 = true
  let supportsShapeV2 = true
  try {
    library = dlopen(path, shapeV2Symbols) as unknown as LoadedCoreLibrary
  } catch (shapeErr) {
    supportsShapeV2 = false
    try {
      library = dlopen(path, v2Symbols) as unknown as LoadedCoreLibrary
    } catch (v2Error) {
      supportsBinaryV2 = false
      try {
        library = dlopen(path, v1Symbols) as unknown as LoadedCoreLibrary
      } catch {
        throw new RealtimeCoreUnavailableError(
          `failed to load realtime core at ${path}: ${(shapeErr as Error).message || (v2Error as Error).message}`
        )
      }
    }
  }

  const ffi = library.symbols
  const abiVersion = Number(ffi.sc_realtime_core_abi_version())
  if (abiVersion !== REALTIME_CORE_ABI_VERSION) {
    library.close()
    throw new RealtimeCoreUnavailableError(
      `realtime core ABI ${abiVersion} does not match host ABI ${REALTIME_CORE_ABI_VERSION}`
    )
  }

  const session = ffi.sc_realtime_core_new(null, 0)
  if (!session) {
    const message = readLastErrorMessage(ffi)
    library.close()
    throw new RealtimeCoreUnavailableError(
      `failed to create realtime core session: ${message}`
    )
  }

  let shapeEngine: Pointer | null = null
  let released = false
  const ensureOpen = () => {
    if (released) {
      throw new RealtimeCoreUnavailableError('realtime core session is closed')
    }
  }

  const ensureShapeEngine = (): Pointer => {
    ensureOpen()
    if (!supportsShapeV2 || !ffi.sc_realtime_core_shape_new || !ffi.sc_realtime_core_shape_handle) {
      throw new RealtimeCoreUnavailableError(
        'loaded realtime core does not support sc_realtime_core_shape_handle'
      )
    }
    if (!shapeEngine) {
      shapeEngine = ffi.sc_realtime_core_shape_new()
      if (!shapeEngine) {
        throw new RealtimeCoreUnavailableError(
          `failed to create realtime core shape engine: ${readLastErrorMessage(ffi)}`
        )
      }
    }
    return shapeEngine
  }

  const mergePackedYrsUpdates = (packed: Uint8Array): Uint8Array => {
    ensureOpen()
    if (!supportsBinaryV2 || !ffi.sc_realtime_core_yrs_merge_v2) {
      throw new RealtimeCoreUnavailableError(
        'loaded realtime core does not support sc_realtime_core_yrs_merge_v2'
      )
    }
    const reply = ffi.sc_realtime_core_yrs_merge_v2(
      packed.byteLength > 0 ? ptr(packed) : null,
      BigInt(packed.byteLength)
    )
    if (!reply) {
      throw new Error(
        `realtime core failed to merge Yrs updates: ${readLastErrorMessage(ffi)}`
      )
    }
    return readOwnedBytes(ffi, reply)
  }

  return {
    abiVersion,
    supportsBinaryV2,
    supportsShapeV2,
    call(request: CoreRequest): CoreResponse {
      ensureOpen()
      const payload = utf8Encoder.encode(JSON.stringify(request))
      const reply = ffi.sc_realtime_core_handle(
        session,
        payload.byteLength > 0 ? ptr(payload) : null,
        BigInt(payload.byteLength)
      )
      return decodeCoreResponse(ffi, reply)
    },
    callShape(request: ShapeCoreRequest): ShapeCoreResponse {
      const enginePtr = ensureShapeEngine()
      const payload = utf8Encoder.encode(JSON.stringify(request))
      const reply = ffi.sc_realtime_core_shape_handle!(
        enginePtr,
        payload.byteLength > 0 ? ptr(payload) : null,
        BigInt(payload.byteLength)
      )
      if (!reply) {
        throw new Error(`realtime core shape request failed: ${readLastErrorMessage(ffi)}`)
      }
      const json = readOwnedString(ffi, reply)
      return JSON.parse(json) as ShapeCoreResponse
    },
    callBinaryFrame(connectionId: string, frame: Uint8Array): CoreResponse {
      ensureOpen()
      if (!supportsBinaryV2 || !ffi.sc_realtime_core_handle_binary_v2) {
        throw new RealtimeCoreUnavailableError(
          'loaded realtime core does not support sc_realtime_core_handle_binary_v2'
        )
      }
      const connBytes = utf8Encoder.encode(connectionId)
      const reply = ffi.sc_realtime_core_handle_binary_v2(
        session,
        connBytes.byteLength > 0 ? ptr(connBytes) : null,
        BigInt(connBytes.byteLength),
        frame.byteLength > 0 ? ptr(frame) : null,
        BigInt(frame.byteLength)
      )
      return decodeCoreResponse(ffi, reply)
    },
    mergePackedYrsUpdates,
    mergeYrsUpdates(updates: readonly Uint8Array[]): Uint8Array {
      return mergePackedYrsUpdates(packYrsUpdates(updates))
    },
    close() {
      if (released) return
      released = true
      if (shapeEngine && ffi.sc_realtime_core_shape_free) {
        ffi.sc_realtime_core_shape_free(shapeEngine)
        shapeEngine = null
      }
      ffi.sc_realtime_core_free(session)
      library.close()
    },
  }
}
