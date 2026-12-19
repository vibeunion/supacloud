/**
 * Realtime engine speaking the Phoenix-channel protocol that
 * @supabase/realtime-js uses (vsn=1.0.0 JSON objects and vsn=2.0.0 JSON arrays,
 * plus Phoenix v2 binary userBroadcastPush / userBroadcast frames): channel
 * join/leave, heartbeat, broadcast, presence, Yrs CRDT binary update compaction,
 * and postgres_changes fed by the trigger-based CDC pipeline in the database layer.
 *
 * Transport-agnostic: sockets are anything with send()/close(), so the same
 * engine works over Node/Bun WebSockets today and an in-process pair in the
 * browser.
 */
import type { CdcEvent, Database } from '../db/database.js'
import { quoteIdent } from '../db/database.js'
import type { EngineUnsubscribe } from '../db/engine.js'
import { verifyJwt } from '../jwt.js'
import type { RequestContext } from '../types.js'
import { corePayloadRef, type CoreRequest, type CoreResponse } from './core-ffi.js'

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

/**
 * The subset of the embedded Realtime core the engine needs. Keeping this
 * structural lets tests inject a fake and keeps `bun:ffi` out of the engine's
 * runtime imports.
 */
export interface RealtimeProtocolCore {
  /** Whether the loaded core exposes ABI v2 binary symbols. */
  readonly supportsBinaryV2?: boolean
  call(request: CoreRequest): CoreResponse
  /**
   * Optional ABI v2 binary fast path (`sc_realtime_core_handle_binary_v2`):
   * ingests Phoenix v2 binary `userBroadcastPush` (`[0x03, ...]`, JSON `encoding === 1`)
   * directly without JS JSON stringification.
   */
  callBinaryFrame?: (connectionId: string, frame: Uint8Array) => CoreResponse
  /**
   * Optional ABI v2 Yrs CRDT merger (`sc_realtime_core_yrs_merge_v2`):
   * merges and compacts raw Yjs v1 binary updates in zero-JSON / zero-Base64 mode.
   */
  mergeYrsUpdates?: (updates: readonly Uint8Array[]) => Uint8Array
  /** Release native resources when the owning backend shuts down. */
  close?: () => void | Promise<void>
}

export interface RealtimeEngineOptions {
  /**
   * Opt-in Rust protocol core. When present, frame parsing, channel state,
   * JSON + Phoenix v2 binary broadcast fan-out, Yrs CRDT compaction, presence
   * and CDC matching move to the core; JWT, RLS, CDC triggers, raw binary
   * payload framing (`encoding === 0`) and column metadata stay in Bun.
   */
  core?: RealtimeProtocolCore
  /** Whether this engine owns the core and should release it on stop. */
  ownsCore?: boolean
}

/** Events handled by the Rust core when it is injected. */
const CORE_EVENTS = new Set(['phx_join', 'phx_leave', 'broadcast', 'presence', 'heartbeat'])

/**
 * Payloads at least this large stay on the Bun heap instead of crossing the
 * core as JSON. The core echoes a marker back and the host splices the text in
 * per socket, so fan-out no longer serializes `subscribers x payload` bytes
 * twice (once in Rust, once in Bun).
 */
const CORE_PAYLOAD_REF_MIN_BYTES = 16 * 1024

/** The minimal socket surface the engine needs; any transport can supply it. */
export interface RealtimeSocketLike {
  /** send a text or binary frame to the client */
  send(data: string | Uint8Array): void
  /** close the connection with an optional WebSocket close code/reason */
  close(code?: number, reason?: string): void
}

/** One message accepted by the Realtime HTTP broadcast endpoint. */
export interface HttpBroadcastMessage {
  /** channel topic, with or without the `realtime:` prefix */
  topic: string
  /** broadcast event name */
  event: string
  /** JSON payload delivered to subscribers */
  payload?: unknown
  /** authorize against realtime.messages RLS before broadcasting */
  private?: boolean
}

/** A decoded Phoenix channel message (normalized from either serializer version). */
interface PhoenixMessage {
  /** channel topic the message targets */
  topic: string
  /** Phoenix event name, e.g. phx_join, heartbeat, broadcast, presence */
  event: string
  /** event-specific payload object */
  payload: Record<string, unknown>
  /** client message ref, echoed on the phx_reply; null for server-initiated pushes */
  ref: string | null
  /** ref of the join that owns this message; present on the v2 array serializer */
  join_ref?: string | null
}

interface PostgresBinding {
  /** server-assigned id echoed to the client so it can route matching events */
  id: number
  /** change type to match: INSERT, UPDATE, DELETE, or `*` for all */
  event: string
  /** schema to watch */
  schema: string
  /** table to watch, or `*` for every table in the schema */
  table: string
  /** optional `col=op.value` row filter (see {@link matchFilter}) */
  filter?: string | undefined
}

interface Channel {
  expiryTimer?: ReturnType<typeof setTimeout>
  /** Phoenix topic, e.g. `realtime:room-1` */
  topic: string
  /** the join message's ref, echoed back on replies for this channel */
  joinRef: string | null
  /** postgres_changes subscriptions requested on join */
  bindings: PostgresBinding[]
  /** echo broadcasts back to the sender (config.broadcast.self) */
  broadcastSelf: boolean
  /** ack a broadcast with a phx_reply (config.broadcast.ack) */
  broadcastAck: boolean
  /** presence identity key; defaults to a random uuid when the client sends none */
  presenceKey: string
  /** whether the client opted into presence tracking */
  presenceEnabled: boolean
  /** whether the client enabled Yrs CRDT binary update compaction on this topic */
  crdtEnabled: boolean
  /** server-assigned ref for this connection's currently tracked meta */
  presenceRef?: string
  /** subscriber auth (from the join's access_token), used to filter by RLS */
  ctx: RequestContext
  /** private channel (RLS-authorized via realtime.messages) */
  private: boolean
  /** whether the subscriber passed the INSERT (write) authorization check */
  canBroadcast: boolean
}

interface Connection {
  /** the underlying transport socket */
  socket: RealtimeSocketLike
  /** channels this connection has joined, keyed by topic */
  channels: Map<string, Channel>
  /** Phoenix serializer version: "1.0.0" = JSON objects, "2.0.0" = JSON arrays */
  vsn: string
}

type PresenceMetas = { metas: Record<string, unknown>[] }

function normalizeBroadcastTopic(raw: string): string {
  const topic = raw.trim().replace(/^realtime:/, '')
  if (!topic) throw new Error('broadcast topic is required')
  return topic
}

/** Holds all live connections and fans database changes and broadcasts out to them. */
export class RealtimeEngine {
  /** HTTP broadcast request limits (aligned with Realtime's bounded payload contract). */
  static readonly MAX_HTTP_BROADCAST_MESSAGES = 100
  static readonly MAX_HTTP_BROADCAST_TOPIC_BYTES = 256
  static readonly MAX_HTTP_BROADCAST_EVENT_BYTES = 256
  static readonly MAX_HTTP_BROADCAST_PAYLOAD_BYTES = 1024 * 1024
  private connections = new Set<Connection>()
  private bindingCounter = 1
  private phxRefCounter = 1
  /** topic → key → metas */
  private presence = new Map<string, Map<string, PresenceMetas>>()
  /** topic → compacted Yjs v1 CRDT state update maintained via `sc_realtime_core_yrs_merge_v2` */
  private crdtSnapshots = new Map<string, Uint8Array>()
  private stopCdc: EngineUnsubscribe | null = null
  private stopDbBroadcast: EngineUnsubscribe | null = null
  private readonly core: RealtimeProtocolCore | undefined
  private readonly ownsCore: boolean
  private coreCounter = 1
  private coreConnections = new Map<Connection, string>()
  private coreConnectionIds = new Map<string, Connection>()
  /** connectionId → topic → metadata needed for RLS and token expiry */
  private corePendingJoins = new Map<string, { conn: Connection; channel: Channel }>()
  /** authorize request id → pending join, so repeated joins cannot cross-authorize */
  private corePendingAuthz = new Map<string, { key: string; conn: Connection; channel: Channel }>()
  /** payload ref id → serialized JSON the host splices back into outgoing frames */
  private corePayloads = new Map<string, string>()
  private corePayloadCounter = 1
  private readonly corePayloadNonce = Math.random().toString(36).slice(2, 10)
  private coreOutcomeDepth = 0

  constructor(
    private db: Database,
    private jwtSecret?: string,
    private resolveExternalToken?: (token: string) => Promise<RequestContext>,
    options: RealtimeEngineOptions = {}
  ) {
    this.core = options.core
    this.ownsCore = options.ownsCore ?? false
  }

  /**
   * Merge and compact multiple Yjs v1 CRDT binary updates into a single minimal
   * state update via `sc_realtime_core_yrs_merge_v2` (zero JSON / Base64).
   */
  mergeCrdtUpdates(updates: readonly Uint8Array[]): Uint8Array {
    if (!this.core?.mergeYrsUpdates || this.core.supportsBinaryV2 === false) {
      throw new Error('Yrs CRDT merge requires the Rust Realtime core ABI v2 (sc_realtime_core_yrs_merge_v2)')
    }
    return this.core.mergeYrsUpdates(updates)
  }

  /**
   * Apply a raw Yjs v1 binary update into a channel's compacted CRDT room state
   * via `sc_realtime_core_yrs_merge_v2` and return the updated snapshot.
   */
  applyCrdtUpdate(topic: string, update: Uint8Array): Uint8Array {
    const existing = this.crdtSnapshots.get(topic)
    const merged = this.mergeCrdtUpdates(existing ? [existing, update] : [update])
    this.crdtSnapshots.set(topic, merged)
    return merged
  }

  /** Return the current compacted Yjs v1 CRDT snapshot for `topic`, if present. */
  getCrdtSnapshot(topic: string): Uint8Array | null {
    return this.crdtSnapshots.get(topic) ?? null
  }

  /** Resolve a subscriber's access token to a role/claims context. */
  private async contextFromToken(token: string | undefined): Promise<RequestContext> {
    if (!token || !this.jwtSecret) return { role: 'anon', claims: null }
    if (this.resolveExternalToken) return this.resolveExternalToken(token)
    const claims = await verifyJwt(token, this.jwtSecret)
    if (!claims) return { role: 'anon', claims: null }
    const role = typeof claims.role === 'string' ? claims.role : 'authenticated'
    return { role, claims }
  }

  /**
   * Authorize a private channel against RLS on realtime.messages, as the
   * subscriber. read = a SELECT policy lets them receive; write = an INSERT
   * policy lets them broadcast. Runs in a transaction that always rolls back so
   * the probe rows never persist.
   */
  private async authorizePrivate(subTopic: string, ctx: RequestContext): Promise<{ read: boolean; write: boolean }> {
    const claims = ctx.claims ? JSON.stringify(ctx.claims) : ''
    try {
      return await this.db.engine.transaction(async (tx) => {
        // seed a probe row for the topic with RLS bypassed (service_role)
        await tx.query(`select set_config('role', 'service_role', true)`)
        await tx.query(
          `insert into realtime.messages (topic, extension, event, payload, private) values ($1, 'broadcast', 'authz', '{}'::jsonb, true)`,
          [subTopic]
        )
        // become the subscriber and set the topic being authorized
        await tx.query(
          `select set_config('role', $1, true), set_config('request.jwt.claims', $2, true), set_config('realtime.topic', $3, true)`,
          [ctx.role, claims, subTopic]
        )
        // read: does a SELECT policy let them see the probe row for this topic?
        const rd = await tx.query<{ n: number }>(
          `select count(*)::int as n from realtime.messages where topic = $1`,
          [subTopic]
        )
        const read = ((rd.rows[0]?.n ?? 0) as number) > 0
        // write: does an INSERT policy let them broadcast? (last query - a
        // failure aborts the tx, which we roll back anyway)
        let write: boolean = true
        try {
          await tx.query(
            `insert into realtime.messages (topic, extension, event, payload, private) values ($1, 'broadcast', 'authz-w', '{}'::jsonb, true)`,
            [subTopic]
          )
        } catch {
          write = false
        }
        throw { __authz: { read, write } }
      })
    } catch (e) {
      const authz = (e as { __authz?: { read: boolean; write: boolean } }).__authz
      if (authz) return authz
      // realtime schema missing / unexpected error → deny (safe default)
      return { read: false, write: false }
    }
  }

  /**
   * Validate and authorize every HTTP broadcast message before delivering any
   * of them. This keeps a multi-message request all-or-nothing: one denied
   * private topic cannot partially publish the rest of the payload.
   */
  async broadcastHttp(messages: HttpBroadcastMessage[], ctx: RequestContext): Promise<void> {
    if (messages.length === 0) throw new Error('messages must not be empty')
    if (messages.length > RealtimeEngine.MAX_HTTP_BROADCAST_MESSAGES) {
      throw new Error(`messages must contain at most ${RealtimeEngine.MAX_HTTP_BROADCAST_MESSAGES} items`)
    }
    const normalized: Array<{ topic: string; event: string; payload: unknown }> = []
    for (const message of messages) {
      if (typeof message.topic !== 'string') throw new Error('broadcast topic must be a string')
      if (typeof message.event !== 'string') throw new Error('broadcast event must be a string')
      const topic = normalizeBroadcastTopic(message.topic)
      if (utf8Encoder.encode(topic).byteLength > RealtimeEngine.MAX_HTTP_BROADCAST_TOPIC_BYTES) {
        throw new Error('broadcast topic is too large')
      }
      const event = message.event.trim()
      if (!event) throw new Error('broadcast event is required')
      if (utf8Encoder.encode(event).byteLength > RealtimeEngine.MAX_HTTP_BROADCAST_EVENT_BYTES) {
        throw new Error('broadcast event is too large')
      }
      let payloadText: string
      try {
        payloadText = JSON.stringify(message.payload ?? null)
      } catch {
        throw new Error('broadcast payload must be JSON serializable')
      }
      if (utf8Encoder.encode(payloadText).byteLength > RealtimeEngine.MAX_HTTP_BROADCAST_PAYLOAD_BYTES) {
        throw new Error('broadcast payload is too large')
      }
      if (message.private === true) {
        const access = await this.authorizePrivate(topic, ctx)
        if (!access.write) throw new Error(`not authorized to broadcast on private topic: ${topic}`)
      }
      normalized.push({ topic, event, payload: message.payload ?? null })
    }
    for (const message of normalized) this.dispatchDbBroadcast(message)
  }

  /** Fan a realtime.send() database broadcast out to a topic's subscribers. */
  private dispatchDbBroadcast(msg: { topic: string; event: string; payload: unknown }): void {
    const full = `realtime:${msg.topic}`
    for (const conn of this.connections) {
      const channel = conn.channels.get(full) ?? conn.channels.get(msg.topic)
      if (!channel) continue
      this.send(conn, {
        topic: channel.topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: msg.event, payload: msg.payload },
        ref: null,
      })
    }
  }

  /** Wire up the CDC and database-broadcast listeners; idempotent once started. */
  async start(): Promise<void> {
    if (this.stopCdc) return
    this.stopCdc = await this.db.onCdcEvent((e) => this.dispatchCdc(e))
    // broadcast-from-database: realtime.send() → pg_notify → fan out to topic
    this.stopDbBroadcast = await this.db.engine.listen('supacloud_lite_realtime_broadcast', (payload) => {
      try {
        this.dispatchDbBroadcast(JSON.parse(payload) as { topic: string; event: string; payload: unknown })
      } catch {
        // malformed payload - drop
      }
    })
  }

  /** Detach listeners and close every open socket (server shutdown). */
  async stop(): Promise<void> {
    const stopCdc = this.stopCdc
    const stopDbBroadcast = this.stopDbBroadcast
    this.stopCdc = null
    this.stopDbBroadcast = null
    for (const conn of this.connections) {
      if (this.core) {
        const id = this.coreConnections.get(conn)
        if (id) this.core.call({ op: 'disconnect', connection_id: id })
      }
      for (const topic of conn.channels.keys()) this.leaveChannel(conn, topic)
      conn.socket.close(1001, 'server shutting down')
    }
    this.coreConnections.clear()
    this.coreConnectionIds.clear()
    this.corePendingJoins.clear()
    this.corePendingAuthz.clear()
    this.crdtSnapshots.clear()
    this.connections.clear()
    const [cdcStop, broadcastStop] = await Promise.allSettled([
      Promise.resolve().then(() => stopCdc?.()),
      Promise.resolve().then(() => stopDbBroadcast?.()),
    ])
    let firstError: unknown
    if (cdcStop.status === 'rejected') firstError = cdcStop.reason
    if (broadcastStop.status === 'rejected') firstError ??= broadcastStop.reason
    if (this.ownsCore) {
      try {
        await this.core?.close?.()
      } catch (error) {
        firstError ??= error
      }
    }
    if (firstError !== undefined) throw firstError
  }

  /** Attach a socket. Returns callbacks the transport must wire up. */
  connect(socket: RealtimeSocketLike, opts: { vsn?: string } = {}): {
    onMessage: (data: string | Uint8Array) => void
    onClose: () => void
  } {
    const conn: Connection = { socket, channels: new Map(), vsn: opts.vsn ?? '1.0.0' }
    this.connections.add(conn)
    if (this.core) {
      const id = `conn_${this.coreCounter++}`
      this.coreConnections.set(conn, id)
      this.coreConnectionIds.set(id, conn)
    }
    return {
      onMessage: (data) => {
        void this.handleMessage(conn, data)
      },
      onClose: () => {
        if (this.core) {
          const id = this.coreConnections.get(conn)
          if (id) {
            const response = this.core.call({ op: 'disconnect', connection_id: id })
            // Presence leaves must reach the sockets that are still open.
            void this.consumeCoreOutcome(response)
            this.coreConnections.delete(conn)
            this.coreConnectionIds.delete(id)
            this.clearCorePendingForConnection(id)
          }
        }
        for (const topic of conn.channels.keys()) this.leaveChannel(conn, topic)
        this.connections.delete(conn)
      },
    }
  }

  private send(conn: Connection, msg: PhoenixMessage): void {
    try {
      const encoded =
        conn.vsn === '2.0.0'
          ? JSON.stringify([msg.join_ref ?? null, msg.ref ?? null, msg.topic, msg.event, msg.payload])
          : JSON.stringify(
              (msg.ref === null || msg.ref === undefined) &&
              (msg.join_ref === null || msg.join_ref === undefined)
                ? { ref: null, topic: msg.topic, event: msg.event, payload: msg.payload }
                : {
                    join_ref: msg.join_ref ?? null,
                    ref: msg.ref ?? null,
                    topic: msg.topic,
                    event: msg.event,
                    payload: msg.payload,
                  },
            )
      conn.socket.send(encoded)
    } catch {
      // transport already closed
    }
  }

  private reply(conn: Connection, orig: PhoenixMessage, status: 'ok' | 'error', response: unknown): void {
    this.send(conn, {
      topic: orig.topic,
      event: 'phx_reply',
      payload: { status, response },
      ref: orig.ref,
      join_ref: orig.join_ref ?? null,
    })
  }

  private async handleMessage(conn: Connection, data: string | Uint8Array): Promise<void> {
    if (typeof data !== 'string') {
      this.handleBinary(conn, data)
      return
    }
    let msg: PhoenixMessage
    try {
      const parsed = JSON.parse(data) as unknown
      if (Array.isArray(parsed)) {
        // Phoenix v2 serializer: [join_ref, ref, topic, event, payload]
        const [join_ref, ref, topic, event, payload] = parsed as [
          string | null,
          string | null,
          string,
          string,
          Record<string, unknown>,
        ]
        msg = { join_ref, ref, topic, event, payload }
      } else {
        msg = parsed as PhoenixMessage
      }
    } catch {
      return
    }
    if (this.core && CORE_EVENTS.has(msg.event)) {
      try {
        await this.handleCoreMessage(conn, msg)
      } catch (error) {
        this.reply(conn, msg, 'error', {
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }
    if (msg.topic === 'phoenix' && msg.event === 'heartbeat') {
      this.reply(conn, msg, 'ok', {})
      return
    }

    // A handler throwing (e.g. an engine error while resolving the join's
    // schema) must never become an unhandled rejection out of the floated
    // onMessage call - reply with a Phoenix error and keep the socket alive.
    try {
      switch (msg.event) {
        case 'phx_join':
          await this.handleJoin(conn, msg)
          break
        case 'phx_leave':
          this.leaveChannel(conn, msg.topic)
          this.reply(conn, msg, 'ok', {})
          break
        case 'broadcast':
          this.handleBroadcast(conn, msg)
          break
        case 'presence':
          this.handlePresence(conn, msg)
          break
        case 'access_token':
          {
            // supabase-js setAuth() refreshes the subscriber's token; re-derive ctx
            const selected = conn.channels.get(msg.topic)
            const channels = selected ? [selected] : [...conn.channels.values()]
            try {
              const token: unknown = msg.payload?.['access_token']
              if (token !== undefined && typeof token !== 'string') throw new Error('Invalid Realtime access token')
              const ctx = await this.contextFromToken(token)
              for (const channel of channels) {
                if (channel.private) {
                  const access = this.db.engine.minimalBootstrap
                    ? { read: true, write: true }
                    : await this.authorizePrivate(channel.topic.replace(/^realtime:/, ''), ctx)
                  if (!access.read) throw new Error('Realtime authentication denied')
                  channel.canBroadcast = access.write
                  const connectionId = this.core ? this.coreConnections.get(conn) : undefined
                  if (connectionId && this.core) {
                    this.core.call({ op: 'authorize', connection_id: connectionId, topic: channel.topic, write: access.write })
                  }
                }
                channel.ctx = ctx
                this.scheduleExternalExpiry(conn, channel)
              }
            } catch (error) {
              if (this.resolveExternalToken) for (const channel of channels) this.leaveChannel(conn, channel.topic)
              throw error
            }
          }
          break
        default:
          break
      }
    } catch (e) {
      this.reply(conn, msg, 'error', { reason: e instanceof Error ? e.message : String(e) })
    }
  }

  // ── Rust protocol core (opt-in) ──────────────────────────────────────

  private async handleCoreMessage(conn: Connection, msg: PhoenixMessage): Promise<void> {
    const connectionId = this.coreConnections.get(conn)
    if (!connectionId || !this.core) return

    if (msg.event === 'phx_join') {
      await this.handleCoreJoin(conn, connectionId, msg)
      return
    }
    // Raw binary broadcast payloads (`Uint8Array`, encoding=0) are framed as
    // Phoenix binary kind-4 `userBroadcast` frames in Bun.
    if (msg.event === 'broadcast' && (msg.payload as { payload?: unknown })?.payload instanceof Uint8Array) {
      this.handleBroadcast(conn, msg)
      return
    }
    if (msg.event === 'phx_leave') {
      this.clearCorePending(this.corePendingKey(connectionId, msg.topic))
      this.leaveChannel(conn, msg.topic)
    }

    const response = this.core.call({
      op: 'frame',
      connection_id: connectionId,
      frame: this.coreFrame(conn, msg, this.coreMessagePayload(msg)),
    })
    await this.consumeCoreOutcome(response)
  }

  /**
   * Broadcast payloads are opaque to the core, so a large one stays on the Bun
   * heap and only a marker crosses the FFI boundary.
   */
  private coreMessagePayload(msg: PhoenixMessage): unknown {
    if (msg.event !== 'broadcast') return msg.payload
    const envelope = msg.payload as { payload?: unknown } | null
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return msg.payload
    if (!('payload' in envelope)) return msg.payload
    return { ...envelope, payload: this.stageCorePayload(envelope.payload).value }
  }

  /**
   * Keep a large payload on the Bun heap and hand the core a marker instead.
   * Returns the value to put on the wire plus the ref id when it was staged.
   */
  private stageCorePayload(
    value: unknown,
    into: Map<string, string> = this.corePayloads
  ): { value: unknown; ref?: string } {
    if (value === null || typeof value !== 'object') return { value }
    const text = JSON.stringify(value)
    if (text.length < CORE_PAYLOAD_REF_MIN_BYTES) return { value }
    const id = `${this.corePayloadNonce}${this.corePayloadCounter++}`
    into.set(id, text)
    return { value: corePayloadRef(id), ref: id }
  }

  /** Encode a core frame, splicing any staged payload markers back in. */
  private encodeCoreFrame(frame: unknown, payloads: Map<string, string> = this.corePayloads): string {
    const encoded = JSON.stringify(frame)
    return payloads.size > 0 ? this.spliceCorePayloads(encoded, payloads) : encoded
  }

  private spliceCorePayloads(encoded: string, payloads: Map<string, string>): string {
    for (const [id, payload] of payloads) {
      const marker = JSON.stringify(corePayloadRef(id))
      if (!encoded.includes(marker)) continue
      encoded = encoded.replaceAll(marker, () => payload)
    }
    return encoded
  }

  private async handleCoreJoin(
    conn: Connection,
    connectionId: string,
    msg: PhoenixMessage
  ): Promise<void> {
    const config = (msg.payload?.['config'] ?? {}) as {
      private?: boolean
      broadcast?: { self?: boolean; ack?: boolean }
      presence?: { key?: string; enabled?: boolean }
      crdt?: { enabled?: boolean }
      postgres_changes?: { event?: string; schema?: string; table?: string; filter?: string }[]
    }

    const token: unknown = msg.payload?.['access_token']
    if (token !== undefined && typeof token !== 'string') throw new Error('Invalid Realtime access token')
    const ctx = await this.contextFromToken(token)
    const isPrivate = config.private === true

    const bindings: PostgresBinding[] = []
    for (const spec of config.postgres_changes ?? []) {
      const binding: PostgresBinding = {
        id: this.bindingCounter++,
        event: (spec.event ?? '*').toUpperCase(),
        schema: spec.schema ?? 'public',
        table: spec.table ?? '*',
        filter: spec.filter,
      }
      bindings.push(binding)
      if (binding.table !== '*') {
        try {
          await this.db.ensureCdcTrigger(binding.schema, binding.table)
        } catch {
          this.reply(conn, msg, 'error', {
            reason: `unable to subscribe to changes on ${binding.schema}.${binding.table}`,
          })
          return
        }
      } else {
        const info = await this.db.getSchemaInfo(binding.schema)
        for (const table of info.tables.keys()) {
          await this.db.ensureCdcTrigger(binding.schema, table).catch(() => {})
        }
      }
    }

    const channel: Channel = {
      topic: msg.topic,
      joinRef: msg.join_ref ?? msg.ref ?? null,
      bindings,
      broadcastSelf: config.broadcast?.self ?? false,
      broadcastAck: config.broadcast?.ack ?? false,
      presenceKey: config.presence?.key || crypto.randomUUID(),
      presenceEnabled: config.presence?.enabled ?? true,
      crdtEnabled: config.crdt?.enabled === true,
      ctx,
      private: isPrivate,
      canBroadcast: !isPrivate,
    }

    const key = this.corePendingKey(connectionId, msg.topic)
    this.clearCorePending(key)
    const pending = { conn, channel }
    this.corePendingJoins.set(key, pending)
    const coreConfig = {
      ...config,
      presence: {
        ...config.presence,
        key: channel.presenceKey,
        enabled: channel.presenceEnabled,
      },
      postgres_changes: bindings.map((b) => ({
        id: b.id,
        event: b.event,
        schema: b.schema,
        table: b.table,
        ...(b.filter ? { filter: b.filter } : {}),
      })),
    }

    const response = this.core!.call({
      op: 'frame',
      connection_id: connectionId,
      frame: this.coreFrame(conn, {
        ...msg,
        payload: { ...(msg.payload ?? {}), config: coreConfig },
      }),
    })
    const needsAuthz = response.effects.some(
      (effect) => effect.type === 'authorize' && effect.connection_id === connectionId && effect.topic === msg.topic
    )
    const authorizeEffect = response.effects.find(
      (effect): effect is Extract<CoreResponse['effects'][number], { type: 'authorize' }> =>
        effect.type === 'authorize' && effect.connection_id === connectionId && effect.topic === msg.topic
    )
    if (authorizeEffect) {
      this.corePendingAuthz.set(authorizeEffect.request_id, { key, ...pending })
    }
    await this.consumeCoreOutcome(response)
    if (!needsAuthz) {
      this.corePendingJoins.delete(key)
      this.commitCoreChannel(pending)
    }
  }

  private async consumeCoreOutcome(response: CoreResponse): Promise<void> {
    this.coreOutcomeDepth += 1
    try {
      for (const effect of response.effects) await this.handleCoreEffect(effect)
      for (const frame of response.frames) this.sendCoreFrame(frame)
    } finally {
      this.coreOutcomeDepth -= 1
      if (this.coreOutcomeDepth === 0) this.corePayloads.clear()
    }
  }

  private async handleCoreEffect(effect: CoreResponse['effects'][number]): Promise<void> {
    if (effect.type !== 'authorize') {
      // Local fan-out already happened in the core; Lite has no cross-instance
      // broadcast bus to persist into.
      return
    }
    const key = this.corePendingKey(effect.connection_id, effect.topic)
    const pendingAuthz = this.corePendingAuthz.get(effect.request_id)
    this.corePendingAuthz.delete(effect.request_id)
    const pending = pendingAuthz ?? this.corePendingJoins.get(key)
    if (!pending || !this.core) {
      this.core?.call({
        op: 'authorize_result',
        connection_id: effect.connection_id,
        request_id: effect.request_id,
        read: false,
        write: false,
        reason: 'Realtime authorization context was lost',
      })
      return
    }

    const sub = effect.topic.replace(/^realtime:/, '')
    const authz = this.db.engine.minimalBootstrap
      ? { read: true, write: true }
      : await this.authorizePrivate(sub, pending.channel.ctx)
    pending.channel.canBroadcast = authz.write
    const response = this.core.call({
      op: 'authorize_result',
      connection_id: effect.connection_id,
      request_id: effect.request_id,
      read: authz.read,
      write: authz.write,
      reason: `You do not have permissions to read from this Channel topic: ${sub}`,
    })
    this.corePendingJoins.delete(pendingAuthz?.key ?? key)
    await this.consumeCoreOutcome(response)
    if (authz.read) this.commitCoreChannel(pending)
  }

  private commitCoreChannel(pending: { conn: Connection; channel: Channel }): void {
    const { conn, channel } = pending
    const existing = conn.channels.get(channel.topic)
    if (existing?.expiryTimer) clearTimeout(existing.expiryTimer)
    conn.channels.set(channel.topic, channel)
    this.scheduleExternalExpiry(conn, channel)
    this.replayCrdtSnapshotIfPresent(conn, channel)

    if (channel.bindings.length > 0) {
      this.send(conn, {
        topic: channel.topic,
        event: 'system',
        payload: {
          status: 'ok',
          extension: 'postgres_changes',
          message: 'Subscribed to PostgreSQL',
          channel: channel.topic.replace(/^realtime:/, ''),
        },
        ref: null,
      })
    }
  }

  private replayCrdtSnapshotIfPresent(conn: Connection, channel: Channel): void {
    if (!channel.crdtEnabled) return
    const snapshot = this.crdtSnapshots.get(channel.topic)
    if (!snapshot || snapshot.byteLength === 0) return
    try {
      conn.socket.send(encodeUserBroadcast(channel.topic, 'crdt_state', snapshot))
    } catch {
      // transport already closed
    }
  }

  private coreFrame(conn: Connection, msg: PhoenixMessage, payload: unknown = msg.payload): unknown {
    if (conn.vsn === '2.0.0') {
      return [msg.join_ref ?? null, msg.ref ?? null, msg.topic, msg.event, payload]
    }
    return {
      join_ref: msg.join_ref ?? null,
      ref: msg.ref ?? null,
      topic: msg.topic,
      event: msg.event,
      payload,
    }
  }

  private sendCoreFrame(frame: CoreResponse['frames'][number]): void {
    const conn = this.coreConnectionIds.get(frame.connection_id)
    if (!conn) return
    try {
      conn.socket.send(this.encodeCoreFrame(frame.frame))
    } catch {
      // transport already closed
    }
  }

  private corePendingKey(connectionId: string, topic: string): string {
    return `${connectionId}\u0000${topic}`
  }

  private clearCorePending(key: string): void {
    this.corePendingJoins.delete(key)
    for (const [requestId, pending] of this.corePendingAuthz) {
      if (pending.key === key) this.corePendingAuthz.delete(requestId)
    }
  }

  private clearCorePendingForConnection(connectionId: string): void {
    const prefix = `${connectionId}\u0000`
    for (const key of this.corePendingJoins.keys()) {
      if (key.startsWith(prefix)) this.clearCorePending(key)
    }
    for (const [requestId, pending] of this.corePendingAuthz) {
      if (pending.key.startsWith(prefix)) this.corePendingAuthz.delete(requestId)
    }
  }

  private async handleJoin(conn: Connection, msg: PhoenixMessage): Promise<void> {
    const config = (msg.payload?.['config'] ?? {}) as {
      private?: boolean
      broadcast?: { self?: boolean; ack?: boolean }
      presence?: { key?: string; enabled?: boolean }
      crdt?: { enabled?: boolean }
      postgres_changes?: { event?: string; schema?: string; table?: string; filter?: string }[]
    }

    const token: unknown = msg.payload?.['access_token']
    if (token !== undefined && typeof token !== 'string') throw new Error('Invalid Realtime access token')
    const ctx = await this.contextFromToken(token)
    const isPrivate = config.private === true
    let canBroadcast: boolean = true
    // Private channels are RLS-authorized against realtime.messages (skipped on
    // subset engines with no RLS). No read policy → join is rejected.
    if (isPrivate && !this.db.engine.minimalBootstrap) {
      const sub = msg.topic.replace(/^realtime:/, '')
      const authz = await this.authorizePrivate(sub, ctx)
      if (!authz.read) {
        this.reply(conn, msg, 'error', {
          reason: `You do not have permissions to read from this Channel topic: ${sub}`,
        })
        return
      }
      canBroadcast = authz.write
    }

    const bindings: PostgresBinding[] = []
    for (const spec of config.postgres_changes ?? []) {
      const binding: PostgresBinding = {
        id: this.bindingCounter++,
        event: (spec.event ?? '*').toUpperCase(),
        schema: spec.schema ?? 'public',
        table: spec.table ?? '*',
        filter: spec.filter,
      }
      bindings.push(binding)
      if (binding.table !== '*') {
        try {
          await this.db.ensureCdcTrigger(binding.schema, binding.table)
        } catch {
          this.reply(conn, msg, 'error', {
            reason: `unable to subscribe to changes on ${binding.schema}.${binding.table}`,
          })
          return
        }
      } else {
        // wildcard table: attach triggers to every table currently in the schema
        const info = await this.db.getSchemaInfo(binding.schema)
        for (const table of info.tables.keys()) {
          await this.db.ensureCdcTrigger(binding.schema, table).catch(() => {})
        }
      }
    }

    const channel: Channel = {
      topic: msg.topic,
      joinRef: msg.join_ref ?? msg.ref ?? null,
      bindings,
      broadcastSelf: config.broadcast?.self ?? false,
      broadcastAck: config.broadcast?.ack ?? false,
      presenceKey: config.presence?.key || crypto.randomUUID(),
      presenceEnabled: config.presence?.enabled ?? true,
      crdtEnabled: config.crdt?.enabled === true,
      ctx,
      private: isPrivate,
      canBroadcast,
    }
    this.leaveChannel(conn, msg.topic)
    conn.channels.set(msg.topic, channel)
    this.scheduleExternalExpiry(conn, channel)

    this.reply(conn, msg, 'ok', {
      postgres_changes: bindings.map((b) => ({
        id: b.id,
        event: b.event,
        schema: b.schema,
        table: b.table,
        ...(b.filter ? { filter: b.filter } : {}),
      })),
    })

    // initial presence snapshot
    if (channel.presenceEnabled) {
      const state = this.presence.get(msg.topic)
      this.send(conn, {
        topic: msg.topic,
        event: 'presence_state',
        payload: state ? Object.fromEntries(state) : {},
        ref: null,
      })
    }

    this.replayCrdtSnapshotIfPresent(conn, channel)

    // postgres_changes readiness signal (realtime-js listens for this)
    if (bindings.length > 0) {
      this.send(conn, {
        topic: msg.topic,
        event: 'system',
        payload: {
          status: 'ok',
          extension: 'postgres_changes',
          message: 'Subscribed to PostgreSQL',
          channel: msg.topic.replace(/^realtime:/, ''),
        },
        ref: null,
      })
    }
  }

  private leaveChannel(conn: Connection, topic: string): void {
    const channel = conn.channels.get(topic)
    if (!channel) return
    if (channel.expiryTimer) clearTimeout(channel.expiryTimer)
    conn.channels.delete(topic)
    this.removePresence(channel)
  }

  private removePresence(channel: Channel): void {
    const presenceRef = channel.presenceRef
    if (!presenceRef) return
    delete channel.presenceRef
    const state = this.presence.get(channel.topic)
    const current = state?.get(channel.presenceKey)
    const leaving = current?.metas.find((meta) => meta['phx_ref'] === presenceRef)
    if (!state || !current || !leaving) return
    const remaining = current.metas.filter((meta) => meta['phx_ref'] !== presenceRef)
    if (remaining.length > 0) {
      state.set(channel.presenceKey, { metas: remaining })
    } else {
      state.delete(channel.presenceKey)
      if (state.size === 0) this.presence.delete(channel.topic)
    }
    this.broadcastToTopic(channel.topic, {
      topic: channel.topic,
      event: 'presence_diff',
      payload: { joins: {}, leaves: { [channel.presenceKey]: { metas: [leaving] } } },
      ref: null,
    })
  }

  private scheduleExternalExpiry(conn: Connection, channel: Channel): void {
    if (channel.expiryTimer) clearTimeout(channel.expiryTimer)
    const expires = channel.ctx.claims?.exp
    if (!this.resolveExternalToken || typeof expires !== 'number') return
    channel.expiryTimer = setTimeout(() => {
      if (expires * 1000 > Date.now()) return this.scheduleExternalExpiry(conn, channel)
      this.leaveChannel(conn, channel.topic)
      this.send(conn, { topic: channel.topic, event: 'phx_error', payload: { reason: 'token expired' }, ref: null })
    }, Math.max(0, Math.min(expires * 1000 - Date.now(), 2_147_483_647)))
    channel.expiryTimer.unref?.()
  }

  /**
   * Phoenix binary serializer, kind 3 (userBroadcastPush):
   * [3, joinRefLen, refLen, topicLen, eventLen, metaLen, encoding,
   *  joinRef, ref, topic, event, meta, payloadBytes]
   * encoding: 0 = raw binary payload, 1 = JSON payload
   */
  private handleBinary(conn: Connection, bytes: Uint8Array): void {
    if (bytes.length < 7 || bytes[0] !== 3) return
    const joinRefLen = bytes[1] ?? 0
    const refLen = bytes[2] ?? 0
    const topicLen = bytes[3] ?? 0
    const eventLen = bytes[4] ?? 0
    const metaLen = bytes[5] ?? 0
    const encoding = bytes[6] ?? 0
    const payloadOffset = 7 + joinRefLen + refLen + topicLen + eventLen + metaLen
    if (bytes.length < payloadOffset) return

    // ABI v2 fast path: route JSON-encoded binary broadcast pushes directly
    // into `sc_realtime_core_handle_binary_v2` without JS JSON parsing/stringifying.
    if (
      encoding === 1 &&
      this.core?.callBinaryFrame &&
      this.core.supportsBinaryV2 !== false
    ) {
      const connectionId = this.coreConnections.get(conn)
      if (connectionId) {
        const payloadByteLength = bytes.byteLength - payloadOffset
        try {
          if (payloadByteLength >= CORE_PAYLOAD_REF_MIN_BYTES) {
            const rawJson = utf8Decoder.decode(bytes.subarray(payloadOffset))
            const parsed = safeJsonParse(rawJson)
            if (parsed !== null && typeof parsed === 'object') {
              const id = `${this.corePayloadNonce}${this.corePayloadCounter++}`
              this.corePayloads.set(id, rawJson.trim())
              const markerBytes = utf8Encoder.encode(JSON.stringify(corePayloadRef(id)))
              const markerFrame = new Uint8Array(payloadOffset + markerBytes.byteLength)
              markerFrame.set(bytes.subarray(0, payloadOffset), 0)
              markerFrame.set(markerBytes, payloadOffset)
              const response = this.core.callBinaryFrame(connectionId, markerFrame)
              void this.consumeCoreOutcome(response)
              return
            }
          }
          const response = this.core.callBinaryFrame(connectionId, bytes)
          void this.consumeCoreOutcome(response)
          return
        } catch {
          // Malformed JSON or UTF-8 inside binary frame: fall back to safeJsonParse
          // so wire behaviour matches the TypeScript engine (`payload: null`).
        }
      }
    }

    let offset: number = 7
    const read = (len: number) => {
      const out = utf8Decoder.decode(bytes.subarray(offset, offset + len))
      offset += len
      return out
    }
    const joinRef = read(joinRefLen)
    const ref = read(refLen)
    const topic = read(topicLen)
    const userEvent = read(eventLen)
    read(metaLen) // metadata - not relayed
    const payloadBytes = bytes.subarray(offset)

    if (encoding === 0) {
      const sender = conn.channels.get(topic)
      if (
        sender &&
        sender.crdtEnabled &&
        (!sender.private || sender.canBroadcast) &&
        this.core?.mergeYrsUpdates &&
        this.core.supportsBinaryV2 !== false
      ) {
        try {
          this.applyCrdtUpdate(topic, payloadBytes)
        } catch {
          // Non-Yjs raw binary frame on a CRDT-enabled topic: still relay raw bytes.
        }
      }
    }

    const payload: Record<string, unknown> = {
      type: 'broadcast',
      event: userEvent,
      payload: encoding === 1 ? safeJsonParse(utf8Decoder.decode(payloadBytes)) : payloadBytes,
    }
    const msg: PhoenixMessage = {
      topic,
      event: 'broadcast',
      payload,
      ref: ref || null,
      join_ref: joinRef || null,
    }
    if (encoding === 1 && this.core) {
      void this.handleCoreMessage(conn, msg)
      return
    }
    this.handleBroadcast(conn, msg)
  }

  private handleBroadcast(conn: Connection, msg: PhoenixMessage): void {
    const sender = conn.channels.get(msg.topic)
    if (!sender) return
    // private channels require INSERT (write) authorization to broadcast
    if (sender.private && !sender.canBroadcast) {
      if (sender.broadcastAck && msg.ref) this.reply(conn, msg, 'error', { reason: 'unauthorized' })
      return
    }
    const userPayload = (msg.payload as { payload?: unknown }).payload
    const binaryFrame =
      userPayload instanceof Uint8Array
        ? encodeUserBroadcast(msg.topic, String((msg.payload as { event?: unknown }).event ?? ''), userPayload)
        : null
    for (const other of this.connections) {
      const channel = other.channels.get(msg.topic)
      if (!channel) continue
      if (other === conn && !sender.broadcastSelf) continue
      if (binaryFrame) {
        try {
          other.socket.send(binaryFrame)
        } catch {
          // transport already closed
        }
      } else {
        this.send(other, { topic: msg.topic, event: 'broadcast', payload: msg.payload, ref: null })
      }
    }
    if (sender.broadcastAck && msg.ref) this.reply(conn, msg, 'ok', {})
  }

  private handlePresence(conn: Connection, msg: PhoenixMessage): void {
    const channel = conn.channels.get(msg.topic)
    if (!channel) return
    if (!channel.presenceEnabled) return
    const event = String((msg.payload?.['event'] ?? '')).toLowerCase()

    if (event === 'track') {
      const payload = { ...((msg.payload?.['payload'] as Record<string, unknown>) ?? {}) }
      delete payload['phx_ref']
      delete payload['phx_ref_prev']
      let state = this.presence.get(msg.topic)
      if (!state) {
        state = new Map()
        this.presence.set(msg.topic, state)
      }
      const current = state.get(channel.presenceKey)
      const previous = current?.metas.find((meta) => meta['phx_ref'] === channel.presenceRef)
      const meta = {
        ...payload,
        phx_ref: `F${this.phxRefCounter++}`,
        ...(previous ? { phx_ref_prev: previous['phx_ref'] } : {}),
      }
      // A shared presence key can belong to multiple connections; replace only our own meta.
      const others = current?.metas.filter((meta) => meta['phx_ref'] !== channel.presenceRef) ?? []
      state.set(channel.presenceKey, { metas: [...others, meta] })
      channel.presenceRef = meta['phx_ref']
      this.broadcastToTopic(msg.topic, {
        topic: msg.topic,
        event: 'presence_diff',
        payload: {
          joins: { [channel.presenceKey]: { metas: [meta] } },
          leaves: previous ? { [channel.presenceKey]: { metas: [previous] } } : {},
        },
        ref: null,
      })
      if (msg.ref) this.reply(conn, msg, 'ok', {})
      return
    }

    if (event === 'untrack') {
      this.removePresence(channel)
      if (msg.ref) this.reply(conn, msg, 'ok', {})
    }
  }

  private broadcastToTopic(topic: string, msg: PhoenixMessage): void {
    for (const conn of this.connections) {
      if (conn.channels.has(topic)) this.send(conn, msg)
    }
  }

  // ── postgres_changes fan-out ──────────────────────────────────────────

  private async dispatchCdc(event: CdcEvent): Promise<void> {
    if (this.core) {
      await this.dispatchCoreCdc(event)
      return
    }
    // column metadata lets realtime-js run its type conversion
    let columns: { name: string; type: string }[] = []
    try {
      const info = await this.db.getSchemaInfo(event.schema)
      columns = (info.tables.get(event.table)?.columns ?? []).map((c) => ({
        name: c.name,
        type: c.udtName,
      }))
    } catch {
      // schema went away - still deliver the event without columns
    }

    // RLS: only deliver a change to a subscriber if their role/claims would let
    // them see the row. INSERT/UPDATE are re-checked by primary key as that
    // subscriber; DELETE cannot be re-queried (the row is gone) - see note below.
    const rlsTables = await this.db.getRlsTables(event.schema).catch(() => new Set<string>())
    const rlsEnabled = rlsTables.has(event.table)
    const pk = rlsEnabled ? (await this.db.getSchemaInfo(event.schema)).tables.get(event.table)?.primaryKey ?? [] : []

    for (const conn of this.connections) {
      for (const channel of conn.channels.values()) {
        const ids = channel.bindings
          .filter((b) => this.bindingMatches(b, event))
          .map((b) => b.id)
        if (ids.length === 0) continue

        if (!(await this.canSee(channel.ctx, event, rlsEnabled, pk))) continue

        this.send(conn, {
          topic: channel.topic,
          event: 'postgres_changes',
          payload: {
            ids,
            data: {
              schema: event.schema,
              table: event.table,
              commit_timestamp: event.commit_timestamp,
              eventType: event.type,
              type: event.type,
              columns,
              record: event.record ?? {},
              old_record: event.old_record ?? {},
              errors: event.errors ?? null,
            },
          },
          ref: null,
        })
      }
    }
  }

  /**
   * Whether a subscriber may receive a given change event under RLS.
   * - service_role (bypassrls) and non-RLS tables: always.
   * - INSERT/UPDATE on an RLS table: re-query the row by PK as the subscriber;
   *   deliver only if the currently visible row still matches the event snapshot.
   * - DELETE on an RLS table: only service_role receives it because the deleted
   *   row can no longer be re-queried safely as an ordinary subscriber.
   */
  private async canSee(ctx: RequestContext, event: CdcEvent, rlsEnabled: boolean, pk: string[]): Promise<boolean> {
    if (!rlsEnabled) return true
    if (ctx.role === 'service_role') return true

    if (event.type === 'DELETE') return false
    if (pk.length === 0) return false

    const record = event.record ?? {}
    const conds = pk.map((c, i) => `${quoteIdent(c)} = $${i + 1}`)
    const params = pk.map((c) => record[c])
    if (params.some((v) => v === undefined)) return false

    try {
      const res = await this.db.withContext(ctx, (q) =>
        q(
          `select to_jsonb(visible_row) as record
           from ${quoteIdent(event.schema)}.${quoteIdent(event.table)} as visible_row
           where ${conds.join(' and ')}
           limit 1`,
          params
        )
      )
      const visibleRecord = (res.rows[0] as { record?: unknown } | undefined)?.record
      return visibleRecord !== undefined && sameJsonValue(visibleRecord, record)
    } catch {
      return false
    }
  }

  /**
   * Core-driven CDC: the Rust core matches bindings and emits per-connection
   * frames; Bun still performs the per-subscriber RLS visibility check before
   * anything reaches a socket.
   */
  private async dispatchCoreCdc(event: CdcEvent): Promise<void> {
    let columns: { name: string; type: string }[] = []
    try {
      const info = await this.db.getSchemaInfo(event.schema)
      columns = (info.tables.get(event.table)?.columns ?? []).map((c) => ({
        name: c.name,
        type: c.udtName,
      }))
    } catch {
      // schema went away - still deliver the event without columns
    }

    const rlsTables = await this.db.getRlsTables(event.schema).catch(() => new Set<string>())
    const rlsEnabled = rlsTables.has(event.table)
    const pk = rlsEnabled
      ? (await this.db.getSchemaInfo(event.schema)).tables.get(event.table)?.primaryKey ?? []
      : []

    // CDC fan-out awaits RLS checks between frames, so it stages into its own
    // table: a concurrent broadcast must not be able to clear it mid-flight.
    const payloads = new Map<string, string>()
    const stagedRecord = this.stageCorePayload(event.record ?? {}, payloads)
    const stagedOldRecord = this.stageCorePayload(event.old_record ?? {}, payloads)
    const response = this.core!.call({
      op: 'cdc',
      event: {
        schema: event.schema,
        table: event.table,
        type: event.type,
        record: event.record ?? {},
        old_record: event.old_record ?? {},
        columns,
        commit_timestamp: event.commit_timestamp,
        errors: event.errors ?? null,
      },
      ...(stagedRecord.ref ? { record_ref: stagedRecord.ref } : {}),
      ...(stagedOldRecord.ref ? { old_record_ref: stagedOldRecord.ref } : {}),
    })

    for (const frame of response.frames) {
      const conn = this.coreConnectionIds.get(frame.connection_id)
      if (!conn) continue
      const topic = coreFrameTopic(frame.frame)
      const channel = topic ? conn.channels.get(topic) : undefined
      if (!channel) continue
      if (!(await this.canSee(channel.ctx, event, rlsEnabled, pk))) continue
      try {
        conn.socket.send(this.encodeCoreFrame(frame.frame, payloads))
      } catch {
        // transport already closed
      }
    }
  }

  private bindingMatches(b: PostgresBinding, e: CdcEvent): boolean {
    if (b.schema !== '*' && b.schema !== e.schema) return false
    if (b.table !== '*' && b.table !== e.table) return false
    if (b.event !== '*' && b.event !== e.type) return false
    if (b.filter) {
      const row = e.type === 'DELETE' ? e.old_record : e.record
      if (!row || !matchFilter(b.filter, row)) return false
    }
    return true
  }
}

/** Topic of an already-encoded Phoenix frame (v1 object or v2 array). */
function coreFrameTopic(frame: unknown): string | undefined {
  if (Array.isArray(frame)) {
    return typeof frame[2] === 'string' ? frame[2] : undefined
  }
  if (frame !== null && typeof frame === 'object' && typeof (frame as { topic?: unknown }).topic === 'string') {
    return (frame as { topic: string }).topic
  }
  return undefined
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(sortJsonValue(left)) === JSON.stringify(sortJsonValue(right))
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
        .map(([key, entry]) => [key, sortJsonValue(entry)])
    )
  }
  return value
}

/** Evaluate a realtime filter string ("col=eq.value") against a row. */
export function matchFilter(filter: string, row: Record<string, unknown>): boolean {
  const m = filter.match(/^([^=]+)=(eq|neq|lt|lte|gt|gte|in)\.(.*)$/s)
  if (!m) return false
  const column = m[1]
  const op = m[2]
  const rawValue = m[3]
  if (!column || !op || rawValue === undefined) return false
  const actual = row[column.trim()]

  if (op === 'in') {
    const list = rawValue.replace(/^\(/, '').replace(/\)$/, '').split(',').map((s) => s.trim())
    return list.some((v) => looseEquals(actual, v))
  }
  if (op === 'eq') return looseEquals(actual, rawValue)
  if (op === 'neq') return !looseEquals(actual, rawValue)

  const a = Number(actual)
  const b = Number(rawValue)
  if (Number.isNaN(a) || Number.isNaN(b)) return false
  switch (op) {
    case 'lt':
      return a < b
    case 'lte':
      return a <= b
    case 'gt':
      return a > b
    case 'gte':
      return a >= b
  }
  return false
}

function looseEquals(actual: unknown, expected: string): boolean {
  if (actual === null || actual === undefined) return expected === 'null'
  return String(actual) === expected
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Phoenix binary serializer, kind 4 (userBroadcast):
 * [4, topicLen, eventLen, metaLen, encoding, topic, event, meta, payloadBytes]
 */
function encodeUserBroadcast(topic: string, event: string, payload: Uint8Array): Uint8Array {
  const topicBytes = utf8Encoder.encode(topic)
  const eventBytes = utf8Encoder.encode(event)
  const out = new Uint8Array(5 + topicBytes.length + eventBytes.length + payload.length)
  out[0] = 4
  out[1] = topicBytes.length
  out[2] = eventBytes.length
  out[3] = 0
  out[4] = 0
  out.set(topicBytes, 5)
  out.set(eventBytes, 5 + topicBytes.length)
  out.set(payload, 5 + topicBytes.length + eventBytes.length)
  return out
}
