import type {
  GovernedWorkerQueuePort,
  QueueWorkerSettingsLike,
  WorkerQueueFailureOptions,
  WorkerQueueMessage,
  WorkerQueueReceiveOptions,
  WorkerQueueReleaseOptions,
} from "./worker.js";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const CRLF = ENCODER.encode("\r\n");
const PING_FRAME = ENCODER.encode("PING\r\n");
const PONG_FRAME = ENCODER.encode("PONG\r\n");
const PLUS_ACK = ENCODER.encode("+ACK");
const PLUS_TERM = ENCODER.encode("+TERM");
const MINUS_NAK = ENCODER.encode("-NAK");

const SAFE_TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_QUEUE_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_JS_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_SUBJECT_TOKEN_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type NatsHeaders = Readonly<Record<string, string>>;

export interface NatsInboundMessage {
  readonly subject: string;
  readonly sid: string;
  readonly replyTo?: string;
  readonly payload: Uint8Array;
  readonly headers?: NatsHeaders;
  readonly statusCode?: number;
  readonly statusText?: string;
}

export interface NatsPublishOptions {
  readonly replyTo?: string;
  readonly headers?: NatsHeaders;
}

export interface NatsSubscribeOptions {
  readonly queueGroup?: string;
  readonly maxMsgs?: number;
}

export interface NatsRequestOptions {
  readonly timeoutMs?: number;
  readonly headers?: NatsHeaders;
  /**
   * When `true`, NATS status replies such as JetStream `404 No Messages` or
   * `408 Request Timeout` resolve instead of rejecting.
   */
  readonly allowStatusMessages?: boolean;
}

export interface NatsSubscription {
  readonly sid: string;
  unsubscribe(maxMsgs?: number): void;
}

/**
 * Minimal wire transport contract implemented by `createBunNatsWireClient` (real
 * `Bun.connect` TCP socket) and `createInMemoryNatsWireClient` (deterministic tests).
 */
export interface NatsWireClient {
  publish(subject: string, payload?: Uint8Array | string, options?: NatsPublishOptions): void;
  subscribe(
    subject: string,
    handler: (message: NatsInboundMessage) => void,
    options?: NatsSubscribeOptions,
  ): NatsSubscription;
  request(
    subject: string,
    payload?: Uint8Array | string,
    options?: NatsRequestOptions,
  ): Promise<NatsInboundMessage>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export class NatsNoRespondersError extends Error {
  readonly code = "NATS_NO_RESPONDERS" as const;
  constructor(readonly subject: string) {
    super(`No NATS responders available for subject "${subject}"`);
    this.name = "NatsNoRespondersError";
  }
}

export class NatsRequestTimeoutError extends Error {
  readonly code = "NATS_REQUEST_TIMEOUT" as const;
  constructor(
    readonly subject: string,
    readonly timeoutMs: number,
  ) {
    super(`NATS request to "${subject}" timed out after ${timeoutMs}ms`);
    this.name = "NatsRequestTimeoutError";
  }
}

export class NatsRpcRemoteError extends Error {
  readonly code: string;
  constructor(
    readonly method: string,
    code: string,
    message: string,
  ) {
    super(message);
    this.name = "NatsRpcRemoteError";
    this.code = code;
  }
}

function assertSafeNatsSubject(subject: string, allowWildcards: boolean): string {
  const trimmed = subject.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 256 ||
    /[\s\r\n\0]/.test(trimmed) ||
    trimmed.startsWith(".") ||
    trimmed.endsWith(".") ||
    trimmed.includes("..")
  ) {
    throw new TypeError(`Invalid NATS subject "${subject}"`);
  }
  const tokens = trimmed.split(".");
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "*" || tok === ">") {
      if (!allowWildcards) {
        throw new TypeError(`Wildcard NATS subject "${subject}" is not allowed here`);
      }
      if (tok === ">" && i !== tokens.length - 1) {
        throw new TypeError(`Invalid NATS tail wildcard in "${subject}"`);
      }
      continue;
    }
    if (tok.includes("*") || tok.includes(">")) {
      throw new TypeError(`Invalid partial wildcard token in NATS subject "${subject}"`);
    }
  }
  return trimmed;
}

function assertSafeQueueGroup(group: string): string {
  const trimmed = group.trim();
  if (!trimmed || trimmed.length > 128 || /[\s\r\n\0.*>]/.test(trimmed)) {
    throw new TypeError(`Invalid NATS queue group "${group}"`);
  }
  return trimmed;
}

function toBytes(payload: Uint8Array | string | undefined): Uint8Array {
  if (payload === undefined) return new Uint8Array(0);
  return typeof payload === "string" ? ENCODER.encode(payload) : payload;
}

function encodeNatsHeaders(headers: NatsHeaders | undefined): Uint8Array | undefined {
  if (!headers) return undefined;
  const entries = Object.entries(headers);
  if (entries.length === 0) return undefined;
  let raw = "NATS/1.0\r\n";
  for (const [key, value] of entries) {
    const k = key.trim();
    if (!k || /[\r\n\0:]/.test(k) || /[\r\n\0]/.test(value)) {
      throw new TypeError(`Invalid NATS header "${key}"`);
    }
    raw += `${k}: ${value}\r\n`;
  }
  raw += "\r\n";
  return ENCODER.encode(raw);
}

export function parseNatsHeaderBlock(block: Uint8Array): {
  statusCode?: number;
  statusText?: string;
  headers: Record<string, string>;
} {
  const text = DECODER.decode(block);
  const lines = text.split("\r\n");
  const statusLine = lines[0] ?? "";
  let statusCode: number | undefined;
  let statusText: string | undefined;
  if (statusLine.startsWith("NATS/1.0")) {
    const rest = statusLine.slice("NATS/1.0".length).trim();
    if (rest.length > 0) {
      const spaceIdx = rest.indexOf(" ");
      const codeStr = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
      if (/^[0-9]{3}$/.test(codeStr)) {
        statusCode = Number(codeStr);
        const desc = spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1).trim();
        if (desc) statusText = desc;
      }
    }
  }
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (key) headers[key] = val;
  }
  return {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(statusText !== undefined ? { statusText } : {}),
    headers,
  };
}

// ── Pure Byte-Stream NATS v1 + Header Wire Protocol Engine ──────────────────

export interface NatsDuplexTransport {
  write(chunk: Uint8Array): void;
  end(): void;
}

export interface NatsWireProtocolOptions {
  readonly user?: string;
  readonly pass?: string;
  readonly token?: string;
  readonly name?: string;
  readonly defaultRequestTimeoutMs?: number;
  readonly onError?: (error: Error) => void;
}

export interface NatsWireProtocolEngine {
  readonly client: NatsWireClient;
  readonly ready: Promise<void>;
  feed(chunk: Uint8Array): void;
  notifyDisconnect(reason?: Error): void;
}

function concatChunks(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const merged = new Uint8Array(a.byteLength + b.byteLength);
  merged.set(a, 0);
  merged.set(b, a.byteLength);
  return merged;
}

function findCrlf(buf: Uint8Array, start: number): number {
  for (let i = start; i + 1 < buf.byteLength; i += 1) {
    if (buf[i] === 13 && buf[i + 1] === 10) return i;
  }
  return -1;
}

/**
 * Deterministic NATS v1 / JetStream byte-stream protocol state machine.
 * Separated from `Bun.connect` socket creation so arbitrary TCP chunk splits,
 * `HPUB`/`HMSG` headers, `503 No Responders`, and multiplexed `_INBOX` requests
 * can be verified offline and driven directly by `Bun.connect` in production.
 */
export function createNatsWireProtocolEngine(
  duplex: NatsDuplexTransport,
  options: NatsWireProtocolOptions = {},
): NatsWireProtocolEngine {
  const defaultTimeoutMs = options.defaultRequestTimeoutMs ?? 5_000;
  let buffer: Uint8Array = new Uint8Array(0);
  let nextSid = 1;
  let nextReq = 1;
  let handshakeSent = false;
  let isReady = false;
  let isClosed = false;

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });

  const subscriptions = new Map<string, (msg: NatsInboundMessage) => void>();
  const pongWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  const inboxPrefix = `_INBOX.${crypto.randomUUID().replace(/-/g, "")}`;
  let inboxSub: NatsSubscription | undefined;
  const pendingRequests = new Map<
    string,
    {
      readonly subject: string;
      readonly allowStatus: boolean;
      readonly timer: ReturnType<typeof setTimeout>;
      readonly resolve: (msg: NatsInboundMessage) => void;
      readonly reject: (err: Error) => void;
    }
  >();

  const emitFrames = (...parts: Uint8Array[]): void => {
    if (isClosed) throw new Error("NATS_CONNECTION_CLOSED");
    if (parts.length === 1) {
      duplex.write(parts[0]!);
      return;
    }
    let total = 0;
    for (const part of parts) total += part.byteLength;
    const frame = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      frame.set(part, offset);
      offset += part.byteLength;
    }
    duplex.write(frame);
  };

  const ensureInboxMux = (): void => {
    if (inboxSub) return;
    inboxSub = client.subscribe(`${inboxPrefix}.*`, (msg) => {
      const waiter = pendingRequests.get(msg.subject);
      if (!waiter) return;
      pendingRequests.delete(msg.subject);
      clearTimeout(waiter.timer);
      if (msg.statusCode === 503 && !waiter.allowStatus) {
        waiter.reject(new NatsNoRespondersError(waiter.subject));
        return;
      }
      if (
        msg.statusCode !== undefined &&
        msg.statusCode >= 400 &&
        !waiter.allowStatus
      ) {
        waiter.reject(
          new Error(
            `NATS status ${msg.statusCode}${msg.statusText ? ` (${msg.statusText})` : ""} on "${waiter.subject}"`,
          ),
        );
        return;
      }
      waiter.resolve(msg);
    });
  };

  const sendConnectHandshake = (): void => {
    if (handshakeSent) return;
    handshakeSent = true;
    const connectPayload: Record<string, unknown> = {
      verbose: false,
      pedantic: false,
      lang: "bun",
      version: "1.5.0",
      protocol: 1,
      headers: true,
      no_responders: true,
      ...(options.name ? { name: options.name } : {}),
      ...(options.user ? { user: options.user } : {}),
      ...(options.pass ? { pass: options.pass } : {}),
      ...(options.token ? { auth_token: options.token } : {}),
    };
    emitFrames(
      ENCODER.encode(`CONNECT ${JSON.stringify(connectPayload)}\r\n`),
      PING_FRAME,
    );
  };

  const failAllPending = (err: Error): void => {
    if (!isReady) rejectReady(err);
    while (pongWaiters.length > 0) {
      pongWaiters.shift()!.reject(err);
    }
    for (const [key, req] of pendingRequests) {
      clearTimeout(req.timer);
      pendingRequests.delete(key);
      req.reject(err);
    }
  };

  const feed = (chunk: Uint8Array): void => {
    if (isClosed || chunk.byteLength === 0) return;
    buffer = concatChunks(buffer, chunk);
    let offset = 0;

    while (offset < buffer.byteLength) {
      const lineEnd = findCrlf(buffer, offset);
      if (lineEnd === -1) break;
      const line = DECODER.decode(buffer.subarray(offset, lineEnd));

      if (line.startsWith("INFO ")) {
        offset = lineEnd + 2;
        sendConnectHandshake();
        continue;
      }
      if (line === "PING") {
        offset = lineEnd + 2;
        if (!isClosed) duplex.write(PONG_FRAME);
        continue;
      }
      if (line === "PONG") {
        offset = lineEnd + 2;
        if (!isReady) {
          isReady = true;
          resolveReady();
        }
        const waiter = pongWaiters.shift();
        if (waiter) waiter.resolve();
        continue;
      }
      if (line === "+OK") {
        offset = lineEnd + 2;
        continue;
      }
      if (line.startsWith("-ERR")) {
        offset = lineEnd + 2;
        const err = new Error(`NATS server error: ${line.slice(4).trim()}`);
        options.onError?.(err);
        if (!isReady) failAllPending(err);
        continue;
      }
      if (line.startsWith("MSG ")) {
        const parts = line.slice(4).trim().split(/\s+/);
        if (parts.length < 3) throw new Error(`Malformed NATS MSG frame: "${line}"`);
        const subject = parts[0]!;
        const sid = parts[1]!;
        const hasReply = parts.length === 4;
        const replyTo = hasReply ? parts[2] : undefined;
        const byteLen = Number(parts[hasReply ? 3 : 2]);
        const bodyStart = lineEnd + 2;
        const frameEnd = bodyStart + byteLen + 2;
        if (buffer.byteLength < frameEnd) break;
        const payload = buffer.slice(bodyStart, bodyStart + byteLen);
        offset = frameEnd;
        const cb = subscriptions.get(sid);
        if (cb) {
          cb({
            subject,
            sid,
            ...(replyTo !== undefined ? { replyTo } : {}),
            payload,
          });
        }
        continue;
      }
      if (line.startsWith("HMSG ")) {
        const parts = line.slice(5).trim().split(/\s+/);
        if (parts.length < 4) throw new Error(`Malformed NATS HMSG frame: "${line}"`);
        const subject = parts[0]!;
        const sid = parts[1]!;
        const hasReply = parts.length === 5;
        const replyTo = hasReply ? parts[2] : undefined;
        const hdrLen = Number(parts[hasReply ? 3 : 2]);
        const totalLen = Number(parts[hasReply ? 4 : 3]);
        const bodyStart = lineEnd + 2;
        const frameEnd = bodyStart + totalLen + 2;
        if (buffer.byteLength < frameEnd) break;
        const parsedHeaders = parseNatsHeaderBlock(buffer.subarray(bodyStart, bodyStart + hdrLen));
        const payload = buffer.slice(bodyStart + hdrLen, bodyStart + totalLen);
        offset = frameEnd;
        const cb = subscriptions.get(sid);
        if (cb) {
          cb({
            subject,
            sid,
            ...(replyTo !== undefined ? { replyTo } : {}),
            payload,
            headers: parsedHeaders.headers,
            ...(parsedHeaders.statusCode !== undefined ? { statusCode: parsedHeaders.statusCode } : {}),
            ...(parsedHeaders.statusText !== undefined ? { statusText: parsedHeaders.statusText } : {}),
          });
        }
        continue;
      }
      offset = lineEnd + 2;
    }

    if (offset > 0) {
      buffer = offset === buffer.byteLength ? new Uint8Array(0) : buffer.slice(offset);
    }
  };

  const client: NatsWireClient = {
    publish(subject, payload, pubOptions) {
      const safeSubj = assertSafeNatsSubject(subject, false);
      const safeReply = pubOptions?.replyTo !== undefined
        ? assertSafeNatsSubject(pubOptions.replyTo, false)
        : undefined;
      const body = toBytes(payload);
      const hdrBytes = encodeNatsHeaders(pubOptions?.headers);
      if (hdrBytes) {
        const total = hdrBytes.byteLength + body.byteLength;
        const head = safeReply
          ? `HPUB ${safeSubj} ${safeReply} ${hdrBytes.byteLength} ${total}\r\n`
          : `HPUB ${safeSubj} ${hdrBytes.byteLength} ${total}\r\n`;
        emitFrames(ENCODER.encode(head), hdrBytes, body, CRLF);
      } else {
        const head = safeReply
          ? `PUB ${safeSubj} ${safeReply} ${body.byteLength}\r\n`
          : `PUB ${safeSubj} ${body.byteLength}\r\n`;
        emitFrames(ENCODER.encode(head), body, CRLF);
      }
    },
    subscribe(subject, handler, subOptions) {
      const safeSubj = assertSafeNatsSubject(subject, true);
      const queue = subOptions?.queueGroup !== undefined
        ? assertSafeQueueGroup(subOptions.queueGroup)
        : undefined;
      const sid = String(nextSid++);
      subscriptions.set(sid, handler);
      const subCmd = queue
        ? `SUB ${safeSubj} ${queue} ${sid}\r\n`
        : `SUB ${safeSubj} ${sid}\r\n`;
      emitFrames(ENCODER.encode(subCmd));
      if (subOptions?.maxMsgs !== undefined) {
        emitFrames(ENCODER.encode(`UNSUB ${sid} ${subOptions.maxMsgs}\r\n`));
      }
      return {
        sid,
        unsubscribe(maxMsgs?: number) {
          if (maxMsgs === undefined) {
            subscriptions.delete(sid);
            if (!isClosed) emitFrames(ENCODER.encode(`UNSUB ${sid}\r\n`));
          } else if (!isClosed) {
            emitFrames(ENCODER.encode(`UNSUB ${sid} ${maxMsgs}\r\n`));
          }
        },
      };
    },
    request(subject, payload, reqOptions) {
      const safeSubj = assertSafeNatsSubject(subject, false);
      const timeoutMs = reqOptions?.timeoutMs ?? defaultTimeoutMs;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
        throw new TypeError("NATS request timeoutMs must be between 1 and 300000");
      }
      ensureInboxMux();
      const replySubject = `${inboxPrefix}.${nextReq++}`;
      return new Promise<NatsInboundMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRequests.delete(replySubject);
          reject(new NatsRequestTimeoutError(safeSubj, timeoutMs));
        }, timeoutMs);
        pendingRequests.set(replySubject, {
          subject: safeSubj,
          allowStatus: reqOptions?.allowStatusMessages ?? false,
          timer,
          resolve,
          reject,
        });
        try {
          client.publish(safeSubj, payload, {
            replyTo: replySubject,
            ...(reqOptions?.headers ? { headers: reqOptions.headers } : {}),
          });
        } catch (err) {
          clearTimeout(timer);
          pendingRequests.delete(replySubject);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    flush() {
      if (isClosed) return Promise.reject(new Error("NATS_CONNECTION_CLOSED"));
      return new Promise<void>((resolve, reject) => {
        pongWaiters.push({ resolve, reject });
        emitFrames(PING_FRAME);
      });
    },
    async close() {
      if (isClosed) return;
      isClosed = true;
      subscriptions.clear();
      failAllPending(new Error("NATS_CONNECTION_CLOSED"));
      duplex.end();
    },
  };

  return {
    client,
    ready,
    feed,
    notifyDisconnect(reason) {
      if (isClosed) return;
      isClosed = true;
      subscriptions.clear();
      failAllPending(reason ?? new Error("NATS_SOCKET_DISCONNECTED"));
    },
  };
}

export interface BunNatsConnectOptions extends NatsWireProtocolOptions {
  /** NATS server URL, e.g. `"nats://127.0.0.1:4222"` or `"nats://user:pass@nats:4222"`. */
  readonly url?: string;
  readonly connectTimeoutMs?: number;
}

/**
 * Connects directly to a NATS Core / JetStream broker over a native `Bun.connect`
 * TCP socket with zero external npm dependencies.
 */
export async function connectBunNatsWireClient(
  options: BunNatsConnectOptions = {},
): Promise<NatsWireClient> {
  const rawUrl = options.url ?? (typeof process !== "undefined" ? process.env["NATS_URL"] : undefined) ?? "nats://127.0.0.1:4222";
  const normalizedUrl = rawUrl.startsWith("nats://") ? `http://${rawUrl.slice("nats://".length)}` : rawUrl;
  const parsed = new URL(normalizedUrl);
  const hostname = parsed.hostname || "127.0.0.1";
  const port = parsed.port ? Number(parsed.port) : 4222;
  const user = options.user ?? (parsed.username ? decodeURIComponent(parsed.username) : undefined);
  const pass = options.pass ?? (parsed.password ? decodeURIComponent(parsed.password) : undefined);
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;

  const pendingWrites: Uint8Array[] = [];
  let activeSocket: { write(data: Uint8Array): number; end(): void } | undefined;
  let engineRef: NatsWireProtocolEngine | undefined;

  const flushWrites = (): void => {
    if (!activeSocket) return;
    while (pendingWrites.length > 0) {
      const head = pendingWrites[0]!;
      const written = activeSocket.write(head);
      if (written >= head.byteLength) {
        pendingWrites.shift();
      } else if (written > 0) {
        pendingWrites[0] = head.subarray(written);
        break;
      } else {
        break;
      }
    }
  };

  const engine = createNatsWireProtocolEngine(
    {
      write(chunk) {
        pendingWrites.push(chunk);
        flushWrites();
      },
      end() {
        pendingWrites.length = 0;
        activeSocket?.end();
      },
    },
    {
      ...options,
      ...(user !== undefined ? { user } : {}),
      ...(pass !== undefined ? { pass } : {}),
    },
  );
  engineRef = engine;

  await Bun.connect({
    hostname,
    port,
    socket: {
      open(socket) {
        activeSocket = socket;
        flushWrites();
      },
      data(_socket, data) {
        engineRef?.feed(new Uint8Array(data));
      },
      drain() {
        flushWrites();
      },
      error(_socket, err) {
        engineRef?.notifyDisconnect(err);
      },
      close() {
        engineRef?.notifyDisconnect(new Error("NATS TCP connection closed"));
      },
    },
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      engine.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out connecting to NATS at ${hostname}:${port}`)),
          connectTimeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return engine.client;
}

// ── Tenant-Scoped NATS Request-Reply RPC & High-Fanout Pub/Sub Bus ──────────

export interface NatsRpcBusOptions {
  readonly wire: NatsWireClient;
  /** Enforces `tenants.<tenantId>.rpc.*` and `tenants.<tenantId>.events.*` isolation. */
  readonly tenantId?: string;
  readonly defaultTimeoutMs?: number;
  readonly defaultQueueGroup?: string;
}

export interface NatsRpcCallOptions {
  readonly timeoutMs?: number;
  readonly headers?: NatsHeaders;
}

export interface NatsRpcServeOptions {
  /** Queue group for horizontal load-balancing across replicas (defaults to `"supacloud-rpc"`). */
  readonly queueGroup?: string;
}

export interface NatsEventSubscribeOptions {
  /** Omit for broadcast fan-out to all replicas; specify to load-balance across a worker group. */
  readonly queueGroup?: string;
}

export interface NatsRpcContext {
  readonly method: string;
  readonly subject: string;
  readonly headers: NatsHeaders;
}

export interface NatsEventEnvelope<T = unknown> {
  readonly topic: string;
  readonly subject: string;
  readonly data: T;
  readonly headers: NatsHeaders;
}

export interface NatsRpcBus {
  call<TReq = unknown, TRes = unknown>(
    method: string,
    request: TReq,
    options?: NatsRpcCallOptions,
  ): Promise<TRes>;
  serve<TReq = unknown, TRes = unknown>(
    method: string,
    handler: (request: TReq, context: NatsRpcContext) => TRes | Promise<TRes>,
    options?: NatsRpcServeOptions,
  ): NatsSubscription;
  publishEvent<T = unknown>(topic: string, data: T, headers?: NatsHeaders): void;
  subscribeEvents<T = unknown>(
    topicFilter: string,
    handler: (event: NatsEventEnvelope<T>) => void | Promise<void>,
    options?: NatsEventSubscribeOptions,
  ): NatsSubscription;
}

function normalizeTenantPrefix(tenantId: string | undefined): string {
  if (tenantId === undefined) return "global";
  const trimmed = tenantId.trim();
  if (!SAFE_TENANT_ID_RE.test(trimmed)) {
    throw new TypeError(`Invalid NATS tenantId "${tenantId}"`);
  }
  return `tenants.${trimmed}`;
}

function assertSafeMethodPath(path: string, allowWildcards: boolean): string {
  const trimmed = path.trim();
  if (!trimmed || trimmed.startsWith("tenants.")) {
    throw new TypeError(`NATS RPC/event name "${path}" must be relative to the tenant scope`);
  }
  return assertSafeNatsSubject(trimmed, allowWildcards);
}

/**
 * High-concurrency service-to-service Request-Reply RPC & Pub/Sub Event Bus over NATS Core.
 * - Multiplexes RPC replies over a single `_INBOX.*` subscription.
 * - Fails fast on `503 No Responders` instead of stalling callers.
 * - Structurally scopes subjects under `tenants.<tenantId>.{rpc,events}.<name>`.
 */
export function createNatsRpcBus(options: NatsRpcBusOptions): NatsRpcBus {
  const prefix = normalizeTenantPrefix(options.tenantId);
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 5_000;
  const defaultQueueGroup = options.defaultQueueGroup ?? "supacloud-rpc";

  return Object.freeze({
    async call<TReq = unknown, TRes = unknown>(
      method: string,
      request: TReq,
      callOptions?: NatsRpcCallOptions,
    ): Promise<TRes> {
      const cleanMethod = assertSafeMethodPath(method, false);
      const subject = `${prefix}.rpc.${cleanMethod}`;
      const encoded = JSON.stringify(request ?? null);
      const reply = await options.wire.request(subject, encoded, {
        timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs,
        ...(callOptions?.headers ? { headers: callOptions.headers } : {}),
      });
      const errCode = reply.headers?.["x-supacloud-rpc-error"];
      const bodyText = DECODER.decode(reply.payload);
      const parsed = bodyText.length > 0 ? (JSON.parse(bodyText) as unknown) : null;
      if (errCode) {
        const message =
          parsed && typeof parsed === "object" && "message" in parsed && typeof (parsed as { message?: unknown }).message === "string"
            ? (parsed as { message: string }).message
            : `Remote RPC "${cleanMethod}" failed`;
        throw new NatsRpcRemoteError(cleanMethod, errCode, message);
      }
      return parsed as TRes;
    },
    serve<TReq = unknown, TRes = unknown>(
      method: string,
      handler: (request: TReq, context: NatsRpcContext) => TRes | Promise<TRes>,
      serveOptions?: NatsRpcServeOptions,
    ): NatsSubscription {
      const cleanMethod = assertSafeMethodPath(method, false);
      const subject = `${prefix}.rpc.${cleanMethod}`;
      const queueGroup = serveOptions?.queueGroup ?? defaultQueueGroup;
      return options.wire.subscribe(
        subject,
        (msg) => {
          if (!msg.replyTo) return;
          const replyTo = msg.replyTo;
          void (async () => {
            try {
              const raw = msg.payload.byteLength > 0
                ? (JSON.parse(DECODER.decode(msg.payload)) as TReq)
                : (null as TReq);
              const result = await handler(raw, {
                method: cleanMethod,
                subject: msg.subject,
                headers: msg.headers ?? {},
              });
              options.wire.publish(replyTo, JSON.stringify(result ?? null));
            } catch (err) {
              const code =
                err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
                  ? (err as { code: string }).code
                  : "RPC_HANDLER_ERROR";
              const message = err instanceof Error ? err.message : "RPC handler failed";
              options.wire.publish(
                replyTo,
                JSON.stringify({ code, message }),
                { headers: { "x-supacloud-rpc-error": code } },
              );
            }
          })();
        },
        { queueGroup },
      );
    },
    publishEvent<T = unknown>(topic: string, data: T, headers?: NatsHeaders): void {
      const cleanTopic = assertSafeMethodPath(topic, false);
      const subject = `${prefix}.events.${cleanTopic}`;
      options.wire.publish(subject, JSON.stringify(data ?? null), headers ? { headers } : undefined);
    },
    subscribeEvents<T = unknown>(
      topicFilter: string,
      handler: (event: NatsEventEnvelope<T>) => void | Promise<void>,
      subOptions?: NatsEventSubscribeOptions,
    ): NatsSubscription {
      const cleanFilter = assertSafeMethodPath(topicFilter, true);
      const subject = `${prefix}.events.${cleanFilter}`;
      const eventPrefix = `${prefix}.events.`;
      return options.wire.subscribe(
        subject,
        (msg) => {
          const relativeTopic = msg.subject.startsWith(eventPrefix)
            ? msg.subject.slice(eventPrefix.length)
            : msg.subject;
          const data = msg.payload.byteLength > 0
            ? (JSON.parse(DECODER.decode(msg.payload)) as T)
            : (null as T);
          void handler({
            topic: relativeTopic,
            subject: msg.subject,
            data,
            headers: msg.headers ?? {},
          });
        },
        subOptions?.queueGroup ? { queueGroup: subOptions.queueGroup } : undefined,
      );
    },
  });
}

// ── NATS JetStream WorkQueue / Replay `@Job` Governed Queue Port ────────────

export interface NatsJetStreamSendOptions {
  /** Deduplication key mapped to JetStream `Nats-Msg-Id` header. */
  readonly jobKey?: string;
  readonly headers?: NatsHeaders;
}

export interface NatsJetStreamQueueMessage extends WorkerQueueMessage {
  readonly id: string;
  readonly payload: unknown;
  readonly subject: string;
  readonly streamSequence?: number;
  readonly readCount: number;
  readonly read_ct: number;
}

export interface NatsJetStreamQueuePortOptions {
  readonly wire: NatsWireClient;
  readonly queueName: string;
  readonly tenantId?: string;
  /** JetStream stream name (defaults to `SC_JOBS_<TENANT>_<QUEUE>`). */
  readonly streamName?: string;
  /** Durable pull consumer name (defaults to `worker_<queueName>`). */
  readonly consumerName?: string;
  /**
   * `"workqueue"` removes messages upon ACK (classic task queue);
   * `"limits"` retains messages for multi-consumer replay across independent `consumerName`s.
   */
  readonly retention?: "workqueue" | "limits";
  readonly defaultVisibilityTimeoutSec?: number;
  /** Default pull batch size per `$JS.API.CONSUMER.MSG.NEXT` round-trip (defaults to `32`, `1..256`). */
  readonly prefetchBatchSize?: number;
  /** Auto-create JetStream Stream and Pull Consumer on first operation (defaults to `true`). */
  readonly ensureTopology?: boolean;
  /** Confirm `+ACK` persistence via JetStream double-ack request (defaults to `true`). */
  readonly doubleAck?: boolean;
  /** Optional subject receiving dead-letter envelopes before `+TERM` (defaults to `<prefix>.dlq.<queueName>`). */
  readonly deadLetterSubject?: string | false;
  readonly requestTimeoutMs?: number;
  readonly settings?: QueueWorkerSettingsLike;
}

export interface NatsJetStreamQueuePort
  extends GovernedWorkerQueuePort<NatsJetStreamQueueMessage, boolean> {
  readonly streamName: string;
  readonly consumerName: string;
  readonly subject: string;
  send(payload: unknown, delaySec?: number, options?: NatsJetStreamSendOptions): Promise<string>;
  close(): Promise<void>;
}

interface ParsedJetStreamAckMeta {
  readonly delivered: number;
  readonly streamSeq: number;
}

/**
 * Extracts `delivered` (`read_ct`) and `streamSeq` from JetStream `$JS.ACK` reply subjects:
 * - v1 (9 tokens): `$JS.ACK.<stream>.<consumer>.<delivered>.<sseq>.<cseq>.<ts>.<pending>`
 * - v2 (12 tokens): `$JS.ACK.<domain>.<accountHash>.<stream>.<consumer>.<delivered>.<sseq>.<cseq>.<ts>.<pending>.<token>`
 */
export function parseJetStreamAckReplySubject(replyTo: string): ParsedJetStreamAckMeta {
  const parts = replyTo.split(".");
  if (parts.length >= 9 && parts[0] === "$JS" && parts[1] === "ACK") {
    const offset = parts.length >= 11 ? 6 : 4;
    const delivered = Number(parts[offset]);
    const streamSeq = Number(parts[offset + 1]);
    if (Number.isSafeInteger(delivered) && delivered >= 1 && Number.isSafeInteger(streamSeq) && streamSeq >= 1) {
      return { delivered, streamSeq };
    }
  }
  return { delivered: 1, streamSeq: 0 };
}

function sanitizeJsIdentifier(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

/**
 * High-concurrency NATS JetStream Pull-Consumer adapter for `@supacloud/host` `@Job` workers.
 * - Absorbs burst writes into append-only JetStream RAFT/file streams with `Nats-Msg-Id` deduplication.
 * - Honors `maxPrefetch` from `createFairTenantQueuePort` so throttled tenants never hoard leases.
 * - Uses native JetStream `-NAK {"delay": <ns>}` for delayed retries and `+TERM` + DLQ publish for poison isolation.
 */
export function createNatsJetStreamQueuePort(
  options: NatsJetStreamQueuePortOptions,
): NatsJetStreamQueuePort {
  if (!options?.wire || typeof options.wire.request !== "function") {
    throw new TypeError("createNatsJetStreamQueuePort requires a NatsWireClient");
  }
  const queueName = options.queueName?.trim();
  if (!queueName || !SAFE_QUEUE_NAME_RE.test(queueName)) {
    throw new TypeError(`Invalid JetStream queueName "${String(options.queueName)}"`);
  }
  if (options.tenantId !== undefined && !SAFE_TENANT_ID_RE.test(options.tenantId.trim())) {
    throw new TypeError(`Invalid JetStream tenantId "${options.tenantId}"`);
  }
  const tenantSegment = options.tenantId?.trim();
  const prefix = tenantSegment ? `tenants.${tenantSegment}` : "global";
  const subject = `${prefix}.jobs.${queueName}`;
  const dlqSubject = options.deadLetterSubject === false
    ? undefined
    : options.deadLetterSubject ?? `${prefix}.dlq.${queueName}`;
  if (dlqSubject !== undefined) assertSafeNatsSubject(dlqSubject, false);

  const defaultStream = sanitizeJsIdentifier(
    `SC_JOBS_${tenantSegment ?? "GLOBAL"}_${queueName}`.toUpperCase(),
  );
  const streamName = options.streamName?.trim() ?? defaultStream;
  const consumerName = options.consumerName?.trim() ?? sanitizeJsIdentifier(`worker_${queueName}`);
  if (!SAFE_JS_NAME_RE.test(streamName) || !SAFE_JS_NAME_RE.test(consumerName)) {
    throw new TypeError("Invalid JetStream streamName or consumerName");
  }

  const defaultVtSec = options.defaultVisibilityTimeoutSec
    ?? options.settings?.default_visibility_timeout_sec
    ?? 30;
  if (!Number.isSafeInteger(defaultVtSec) || defaultVtSec < 1 || defaultVtSec > 86_400) {
    throw new TypeError("JetStream defaultVisibilityTimeoutSec must be between 1 and 86400");
  }
  const prefetchBatchSize = options.prefetchBatchSize ?? 32;
  if (!Number.isSafeInteger(prefetchBatchSize) || prefetchBatchSize < 1 || prefetchBatchSize > 256) {
    throw new TypeError("JetStream prefetchBatchSize must be between 1 and 256");
  }
  const requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
  const retention = options.retention ?? "workqueue";
  const doubleAck = options.doubleAck ?? true;
  const frozenSettings: QueueWorkerSettingsLike = Object.freeze({
    default_visibility_timeout_sec: defaultVtSec,
    ...(options.settings ?? {}),
  });

  let topologyPromise: Promise<void> | undefined;
  let leaseSeq = 0;
  let pullSeq = 0;
  const pullInboxBase = `_JSPULL.${crypto.randomUUID().replace(/-/g, "")}`;
  const buffered: Array<{ msg: NatsJetStreamQueueMessage; ackSubject: string; expiresAtMs: number }> = [];
  const inFlight = new Map<string, { ackSubject: string; msg: NatsJetStreamQueueMessage }>();

  const ensureTopology = (): Promise<void> => {
    if (options.ensureTopology === false) return Promise.resolve();
    topologyPromise ??= (async () => {
      const subjects = dlqSubject ? [subject, dlqSubject] : [subject];
      const infoRes = await options.wire.request(
        `$JS.API.STREAM.INFO.${streamName}`,
        "",
        { timeoutMs: requestTimeoutMs },
      );
      const infoJson = JSON.parse(DECODER.decode(infoRes.payload)) as { error?: { code?: number } };
      if (infoJson.error) {
        const createStreamRes = await options.wire.request(
          `$JS.API.STREAM.CREATE.${streamName}`,
          JSON.stringify({
            name: streamName,
            subjects,
            retention,
            storage: "file",
            duplicate_window: 120_000_000_000, // 120s in ns
          }),
          { timeoutMs: requestTimeoutMs },
        );
        const created = JSON.parse(DECODER.decode(createStreamRes.payload)) as { error?: { description?: string } };
        if (created.error) {
          throw new Error(`JetStream stream creation failed: ${created.error.description ?? "unknown"}`);
        }
      }

      const maxDeliver = frozenSettings.max_attempts !== undefined
        ? Math.max(1, frozenSettings.max_attempts)
        : -1;
      const maxAckPending = frozenSettings.max_in_flight !== undefined
        ? Math.max(prefetchBatchSize, frozenSettings.max_in_flight * 2)
        : 1024;
      const createConsumerRes = await options.wire.request(
        `$JS.API.CONSUMER.CREATE.${streamName}.${consumerName}`,
        JSON.stringify({
          stream_name: streamName,
          durable_name: consumerName,
          config: {
            durable_name: consumerName,
            ack_policy: "explicit",
            ack_wait: defaultVtSec * 1_000_000_000,
            filter_subject: subject,
            max_deliver: maxDeliver,
            max_ack_pending: maxAckPending,
          },
        }),
        { timeoutMs: requestTimeoutMs },
      );
      const consumerJson = JSON.parse(DECODER.decode(createConsumerRes.payload)) as { error?: { description?: string } };
      if (consumerJson.error) {
        throw new Error(`JetStream consumer creation failed: ${consumerJson.error.description ?? "unknown"}`);
      }
    })().catch((err) => {
      topologyPromise = undefined;
      throw err;
    });
    return topologyPromise;
  };

  const popValidBuffered = (): NatsJetStreamQueueMessage | null => {
    const now = Date.now();
    while (buffered.length > 0) {
      const head = buffered.shift()!;
      if (head.expiresAtMs > now + 500) {
        inFlight.set(head.msg.id, { ackSubject: head.ackSubject, msg: head.msg });
        return head.msg;
      }
      // Expired prefetched lease: release back immediately so another replica can claim it
      options.wire.publish(head.ackSubject, MINUS_NAK);
    }
    return null;
  };

  return Object.freeze({
    streamName,
    consumerName,
    subject,
    async send(
      payload: unknown,
      delaySec = 0,
      sendOptions?: NatsJetStreamSendOptions,
    ): Promise<string> {
      if (!Number.isFinite(delaySec) || delaySec < 0 || delaySec > 86_400) {
        throw new TypeError("JetStream send delaySec must be between 0 and 86400");
      }
      const serialized = JSON.stringify(payload ?? null);
      if (serialized === undefined) {
        throw new TypeError("JetStream payload must be JSON-serializable");
      }
      await ensureTopology();
      const headers: Record<string, string> = { ...(sendOptions?.headers ?? {}) };
      if (sendOptions?.jobKey !== undefined) {
        const key = sendOptions.jobKey.trim();
        if (!key || !SAFE_SUBJECT_TOKEN_RE.test(key.replace(/[:.@]/g, "_"))) {
          throw new TypeError("Invalid JetStream jobKey");
        }
        headers["Nats-Msg-Id"] = key;
      }
      if (delaySec > 0) {
        headers["Nats-Expected-Delay-Sec"] = String(Math.ceil(delaySec));
      }
      const ackRes = await options.wire.request(subject, serialized, {
        timeoutMs: requestTimeoutMs,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      });
      const ackJson = JSON.parse(DECODER.decode(ackRes.payload)) as {
        seq?: number;
        error?: { description?: string };
      };
      if (ackJson.error || typeof ackJson.seq !== "number") {
        throw new Error(
          `JetStream publish unconfirmed: ${ackJson.error?.description ?? "missing sequence receipt"}`,
        );
      }
      return String(ackJson.seq);
    },
    async receive(receiveOptions?: WorkerQueueReceiveOptions): Promise<NatsJetStreamQueueMessage | null> {
      const vtSec = receiveOptions?.visibilityTimeoutSec
        ?? receiveOptions?.sleepSeconds
        ?? receiveOptions?.sleep_seconds
        ?? defaultVtSec;
      if (!Number.isFinite(vtSec) || vtSec <= 0 || vtSec > 86_400) {
        throw new TypeError("JetStream visibilityTimeoutSec must be between 1 and 86400");
      }
      if (receiveOptions?.maxPrefetch !== undefined) {
        if (
          !Number.isSafeInteger(receiveOptions.maxPrefetch) ||
          receiveOptions.maxPrefetch < 1 ||
          receiveOptions.maxPrefetch > 256
        ) {
          throw new TypeError("JetStream maxPrefetch must be an integer between 1 and 256");
        }
      }

      const fromBuffer = popValidBuffered();
      if (fromBuffer) return fromBuffer;

      await ensureTopology();
      const batch = receiveOptions?.maxPrefetch !== undefined
        ? Math.min(prefetchBatchSize, receiveOptions.maxPrefetch)
        : prefetchBatchSize;

      const replyInbox = `${pullInboxBase}.${++pullSeq}`;
      const pulled: NatsInboundMessage[] = [];
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (cb: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sub.unsubscribe();
          cb();
        };
        const timer = setTimeout(() => finish(resolve), requestTimeoutMs);
        const sub = options.wire.subscribe(
          replyInbox,
          (msg) => {
            if (msg.statusCode === 404 || msg.statusCode === 408) {
              finish(resolve);
              return;
            }
            if (msg.statusCode !== undefined && msg.statusCode >= 400) {
              finish(() => reject(new Error(`JetStream pull failed with status ${msg.statusCode}`)));
              return;
            }
            pulled.push(msg);
            if (pulled.length >= batch) {
              finish(resolve);
            }
          },
          { maxMsgs: batch + 1 },
        );
        try {
          options.wire.publish(
            `$JS.API.CONSUMER.MSG.NEXT.${streamName}.${consumerName}`,
            JSON.stringify({ batch, no_wait: true }),
            { replyTo: replyInbox },
          );
        } catch (err) {
          finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        }
      });

      if (pulled.length === 0) return null;
      const expiresAtMs = Date.now() + Math.ceil(vtSec) * 1_000;
      for (const raw of pulled) {
        if (!raw.replyTo) continue;
        const meta = parseJetStreamAckReplySubject(raw.replyTo);
        let decodedPayload: unknown;
        const rawText = DECODER.decode(raw.payload);
        try {
          decodedPayload = rawText.length > 0 ? JSON.parse(rawText) : null;
        } catch {
          // Preserve unparseable raw text so decodeClaim can fail & dead-letter deterministically
          decodedPayload = rawText;
        }
        const id = `${streamName}:${meta.streamSeq || ++leaseSeq}:${++leaseSeq}`;
        buffered.push({
          ackSubject: raw.replyTo,
          expiresAtMs,
          msg: {
            id,
            payload: decodedPayload,
            subject: raw.subject,
            ...(meta.streamSeq > 0 ? { streamSequence: meta.streamSeq } : {}),
            readCount: meta.delivered,
            read_ct: meta.delivered,
          },
        });
      }
      return popValidBuffered();
    },
    async ack(messageId: string | number): Promise<boolean> {
      const key = String(messageId);
      const entry = inFlight.get(key);
      if (!entry) return false;
      inFlight.delete(key);
      if (!doubleAck) {
        options.wire.publish(entry.ackSubject, PLUS_ACK);
        return true;
      }
      const reply = await options.wire.request(entry.ackSubject, PLUS_ACK, {
        timeoutMs: requestTimeoutMs,
      });
      const text = DECODER.decode(reply.payload).trim();
      return text === "+OK" || text === "" || text.startsWith("{");
    },
    async release(messageId: string | number, releaseOptions?: WorkerQueueReleaseOptions): Promise<void> {
      const key = String(messageId);
      const entry = inFlight.get(key);
      if (!entry) throw new Error(`JETSTREAM_UNKNOWN_LEASE: "${key}"`);
      inFlight.delete(key);
      const delayMs = releaseOptions?.delayMs
        ?? ((releaseOptions?.sleepSeconds ?? releaseOptions?.sleep_seconds ?? 0) * 1_000);
      if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 86_400_000) {
        throw new TypeError("JetStream release delay must be between 0 and 86400s");
      }
      if (delayMs > 0) {
        const delayNs = Math.round(delayMs * 1_000_000);
        options.wire.publish(entry.ackSubject, JSON.stringify({ delay: delayNs }).replace(/^/, "-NAK "));
      } else {
        options.wire.publish(entry.ackSubject, MINUS_NAK);
      }
    },
    async fail(messageId: string | number, failureOptions?: WorkerQueueFailureOptions): Promise<boolean> {
      const key = String(messageId);
      const entry = inFlight.get(key);
      if (!entry) return false;
      inFlight.delete(key);
      if ((failureOptions?.deadLetter ?? true) && dlqSubject !== undefined) {
        const dlqAck = await options.wire.request(
          dlqSubject,
          JSON.stringify({
            queueName,
            streamName,
            consumerName,
            messageId: key,
            streamSequence: entry.msg.streamSequence,
            attempt: entry.msg.readCount,
            error: failureOptions?.error ?? "Worker job failed",
            failedAt: new Date().toISOString(),
            payload: entry.msg.payload,
          }),
          { timeoutMs: requestTimeoutMs },
        );
        const dlqJson = JSON.parse(DECODER.decode(dlqAck.payload)) as { seq?: number; error?: unknown };
        if (dlqJson.error || typeof dlqJson.seq !== "number") {
          return false;
        }
      }
      options.wire.publish(entry.ackSubject, PLUS_TERM);
      return true;
    },
    getSettings(): QueueWorkerSettingsLike {
      return frozenSettings;
    },
    async close(): Promise<void> {
      while (buffered.length > 0) {
        const item = buffered.shift()!;
        try {
          options.wire.publish(item.ackSubject, MINUS_NAK);
        } catch {
          // Ignore transport teardown errors while returning unconsumed prefetch leases.
        }
      }
    },
  });
}

// ── In-Memory NATS Core + JetStream Broker (Offline Testing & Local Dev) ────

interface SimStreamMessage {
  readonly seq: number;
  readonly subject: string;
  readonly payload: Uint8Array;
  readonly headers?: NatsHeaders;
}

interface SimConsumerEntry {
  readonly config: {
    readonly ack_wait?: number;
    readonly filter_subject?: string;
    readonly max_deliver?: number;
  };
  cursorSeq: number;
  readonly deliveries: Map<number, number>;
  readonly acked: Set<number>;
  readonly terminated: Set<number>;
  readonly invisibleUntilMs: Map<number, number>;
}

interface SimStream {
  readonly name: string;
  readonly subjects: string[];
  readonly retention: "workqueue" | "limits";
  nextSeq: number;
  readonly messages: SimStreamMessage[];
  readonly msgIds: Map<string, number>;
  readonly consumers: Map<string, SimConsumerEntry>;
}

export function natsSubjectMatches(filter: string, subject: string): boolean {
  const fTokens = filter.split(".");
  const sTokens = subject.split(".");
  for (let i = 0; i < fTokens.length; i += 1) {
    const ft = fTokens[i]!;
    if (ft === ">") return sTokens.length >= i + 1;
    if (i >= sTokens.length) return false;
    if (ft !== "*" && ft !== sTokens[i]) return false;
  }
  return fTokens.length === sTokens.length;
}

/**
 * Full in-memory NATS Core + JetStream broker speaking `NatsWireClient`, supporting
 * wildcard subjects, Queue Group load-balancing, `503 No Responders`, JetStream
 * WorkQueue/Limits streams, `Nats-Msg-Id` deduplication, Pull Consumers, `+ACK`,
 * `-NAK {"delay": ns}`, and `+TERM`.
 */
export function createInMemoryNatsBroker(): {
  connect(): NatsWireClient;
  inspectStream(name: string): { readonly messageCount: number; readonly subjects: readonly string[] } | undefined;
} {
  let nextSid = 1;
  let rrCounter = 0;
  const subs = new Map<
    string,
    {
      sid: string;
      filter: string;
      queueGroup?: string;
      remaining?: number;
      closed: boolean;
      handler: (msg: NatsInboundMessage) => void;
    }
  >();
  const streams = new Map<string, SimStream>();

  const deliverToSubscribers = (
    subject: string,
    payload: Uint8Array,
    options?: { replyTo?: string; headers?: NatsHeaders; statusCode?: number; statusText?: string },
  ): number => {
    let matched = 0;
    const queueBuckets = new Map<string, Array<typeof subs extends Map<string, infer V> ? V : never>>();
    const directTargets: Array<typeof subs extends Map<string, infer V> ? V : never> = [];

    for (const sub of subs.values()) {
      if (sub.closed || !natsSubjectMatches(sub.filter, subject)) continue;
      if (sub.queueGroup) {
        let bucket = queueBuckets.get(sub.queueGroup);
        if (!bucket) {
          bucket = [];
          queueBuckets.set(sub.queueGroup, bucket);
        }
        bucket.push(sub);
      } else {
        directTargets.push(sub);
      }
    }

    for (const bucket of queueBuckets.values()) {
      const picked = bucket[rrCounter++ % bucket.length]!;
      directTargets.push(picked);
    }

    for (const target of directTargets) {
      if (target.closed) continue;
      matched += 1;
      if (target.remaining !== undefined) {
        target.remaining -= 1;
        if (target.remaining <= 0) {
          target.closed = true;
          subs.delete(target.sid);
        }
      }
      queueMicrotask(() => {
        target.handler({
          subject,
          sid: target.sid,
          ...(options?.replyTo !== undefined ? { replyTo: options.replyTo } : {}),
          payload,
          ...(options?.headers ? { headers: options.headers } : {}),
          ...(options?.statusCode !== undefined ? { statusCode: options.statusCode } : {}),
          ...(options?.statusText !== undefined ? { statusText: options.statusText } : {}),
        });
      });
    }
    return matched;
  };

  const handleJetStreamControl = (
    subject: string,
    payload: Uint8Array,
    replyTo: string | undefined,
  ): boolean => {
    if (subject.startsWith("$JS.API.STREAM.INFO.")) {
      const name = subject.slice("$JS.API.STREAM.INFO.".length);
      const stream = streams.get(name);
      if (replyTo) {
        const res = stream
          ? { config: { name: stream.name, subjects: stream.subjects }, state: { messages: stream.messages.length } }
          : { error: { code: 404, description: "stream not found" } };
        deliverToSubscribers(replyTo, ENCODER.encode(JSON.stringify(res)));
      }
      return true;
    }
    if (subject.startsWith("$JS.API.STREAM.CREATE.")) {
      const name = subject.slice("$JS.API.STREAM.CREATE.".length);
      const cfg = JSON.parse(DECODER.decode(payload)) as {
        subjects?: string[];
        retention?: "workqueue" | "limits";
      };
      if (!streams.has(name)) {
        streams.set(name, {
          name,
          subjects: cfg.subjects ?? [name],
          retention: cfg.retention ?? "workqueue",
          nextSeq: 1,
          messages: [],
          msgIds: new Map(),
          consumers: new Map(),
        });
      }
      if (replyTo) {
        deliverToSubscribers(replyTo, ENCODER.encode(JSON.stringify({ config: { name }, created: true })));
      }
      return true;
    }
    if (subject.startsWith("$JS.API.CONSUMER.CREATE.")) {
      const rest = subject.slice("$JS.API.CONSUMER.CREATE.".length);
      const [streamName, consumerName] = rest.split(".");
      const stream = streamName ? streams.get(streamName) : undefined;
      if (!stream || !consumerName) {
        if (replyTo) {
          deliverToSubscribers(replyTo, ENCODER.encode(JSON.stringify({ error: { code: 404, description: "stream not found" } })));
        }
        return true;
      }
      const body = JSON.parse(DECODER.decode(payload)) as {
        config?: { ack_wait?: number; filter_subject?: string; max_deliver?: number };
      };
      if (!stream.consumers.has(consumerName)) {
        stream.consumers.set(consumerName, {
          config: body.config ?? {},
          cursorSeq: 0,
          deliveries: new Map(),
          acked: new Set(),
          terminated: new Set(),
          invisibleUntilMs: new Map(),
        });
      }
      if (replyTo) {
        deliverToSubscribers(replyTo, ENCODER.encode(JSON.stringify({ stream_name: streamName, name: consumerName })));
      }
      return true;
    }
    if (subject.startsWith("$JS.API.CONSUMER.MSG.NEXT.")) {
      const rest = subject.slice("$JS.API.CONSUMER.MSG.NEXT.".length);
      const [streamName, consumerName] = rest.split(".");
      const stream = streamName ? streams.get(streamName) : undefined;
      const consumer = stream && consumerName ? stream.consumers.get(consumerName) : undefined;
      if (!stream || !consumer || !replyTo) return true;
      const req = payload.byteLength > 0
        ? (JSON.parse(DECODER.decode(payload)) as { batch?: number; no_wait?: boolean })
        : {};
      const batch = Math.max(1, req.batch ?? 1);
      const noWait = req.no_wait ?? false;
      const ackWaitMs = Math.max(100, Math.round((consumer.config.ack_wait ?? 30_000_000_000) / 1_000_000));
      const now = Date.now();
      let sent = 0;

      for (const msg of stream.messages) {
        if (sent >= batch) break;
        if (consumer.acked.has(msg.seq) || consumer.terminated.has(msg.seq)) continue;
        if (consumer.config.filter_subject && !natsSubjectMatches(consumer.config.filter_subject, msg.subject)) {
          continue;
        }
        const invisibleUntil = consumer.invisibleUntilMs.get(msg.seq) ?? 0;
        if (invisibleUntil > now) continue;

        const nextDelivery = (consumer.deliveries.get(msg.seq) ?? 0) + 1;
        if (
          consumer.config.max_deliver !== undefined &&
          consumer.config.max_deliver > 0 &&
          nextDelivery > consumer.config.max_deliver
        ) {
          consumer.terminated.add(msg.seq);
          continue;
        }
        consumer.deliveries.set(msg.seq, nextDelivery);
        consumer.invisibleUntilMs.set(msg.seq, now + ackWaitMs);
        consumer.cursorSeq = Math.max(consumer.cursorSeq, msg.seq);
        const ackReply = `$JS.ACK.${stream.name}.${consumerName}.${nextDelivery}.${msg.seq}.${sent + 1}.${now * 1_000_000}.0`;
        deliverToSubscribers(replyTo, msg.payload, {
          replyTo: ackReply,
          ...(msg.headers ? { headers: msg.headers } : {}),
        });
        sent += 1;
      }

      if (sent === 0) {
        deliverToSubscribers(replyTo, new Uint8Array(0), {
          statusCode: 404,
          statusText: "No Messages",
        });
      } else if (noWait && sent < batch) {
        deliverToSubscribers(replyTo, new Uint8Array(0), {
          statusCode: 408,
          statusText: "Request Timeout",
          headers: { "Nats-Pending-Messages": String(batch - sent) },
        });
      }
      return true;
    }
    if (subject.startsWith("$JS.ACK.")) {
      const parts = subject.split(".");
      const streamName = parts[2];
      const consumerName = parts[3];
      const seq = Number(parts[5]);
      const stream = streamName ? streams.get(streamName) : undefined;
      const consumer = stream && consumerName ? stream.consumers.get(consumerName) : undefined;
      if (!stream || !consumer || !Number.isSafeInteger(seq)) return true;
      const cmd = DECODER.decode(payload).trim();
      if (cmd.startsWith("+ACK") || cmd.startsWith("+WPI")) {
        consumer.acked.add(seq);
        consumer.invisibleUntilMs.delete(seq);
        if (stream.retention === "workqueue") {
          const idx = stream.messages.findIndex((m) => m.seq === seq);
          if (idx !== -1) stream.messages.splice(idx, 1);
        }
        if (replyTo) deliverToSubscribers(replyTo, ENCODER.encode("+OK"));
      } else if (cmd.startsWith("+TERM")) {
        consumer.terminated.add(seq);
        consumer.invisibleUntilMs.delete(seq);
        if (stream.retention === "workqueue") {
          const idx = stream.messages.findIndex((m) => m.seq === seq);
          if (idx !== -1) stream.messages.splice(idx, 1);
        }
        if (replyTo) deliverToSubscribers(replyTo, ENCODER.encode("+OK"));
      } else if (cmd.startsWith("-NAK")) {
        const jsonPart = cmd.slice(4).trim();
        let delayMs = 0;
        if (jsonPart.startsWith("{")) {
          const parsed = JSON.parse(jsonPart) as { delay?: number };
          if (typeof parsed.delay === "number" && parsed.delay > 0) {
            delayMs = Math.ceil(parsed.delay / 1_000_000);
          }
        }
        consumer.invisibleUntilMs.set(seq, Date.now() + delayMs);
      }
      return true;
    }
    return false;
  };

  const tryAppendToMatchingStream = (
    subject: string,
    payload: Uint8Array,
    headers: NatsHeaders | undefined,
    replyTo: string | undefined,
  ): boolean => {
    for (const stream of streams.values()) {
      if (stream.subjects.some((filter) => natsSubjectMatches(filter, subject))) {
        const msgId = headers?.["Nats-Msg-Id"];
        if (msgId && stream.msgIds.has(msgId)) {
          const existingSeq = stream.msgIds.get(msgId)!;
          if (replyTo) {
            deliverToSubscribers(
              replyTo,
              ENCODER.encode(JSON.stringify({ stream: stream.name, seq: existingSeq, duplicate: true })),
            );
          }
          return true;
        }
        const seq = stream.nextSeq++;
        if (msgId) stream.msgIds.set(msgId, seq);
        stream.messages.push({
          seq,
          subject,
          payload: payload.slice(),
          ...(headers ? { headers } : {}),
        });
        deliverToSubscribers(subject, payload, { ...(headers ? { headers } : {}) });
        if (replyTo) {
          deliverToSubscribers(
            replyTo,
            ENCODER.encode(JSON.stringify({ stream: stream.name, seq })),
          );
        }
        return true;
      }
    }
    return false;
  };

  return {
    inspectStream(name: string) {
      const s = streams.get(name);
      return s ? { messageCount: s.messages.length, subjects: [...s.subjects] } : undefined;
    },
    connect(): NatsWireClient {
      const localSids = new Set<string>();
      let closed = false;
      let reqCounter = 1;
      const inboxPrefix = `_MEMINBOX.${crypto.randomUUID().replace(/-/g, "")}`;

      const client: NatsWireClient = {
        publish(subject, payload, pubOptions) {
          if (closed) throw new Error("NATS_CONNECTION_CLOSED");
          const safeSubj = assertSafeNatsSubject(subject, false);
          const bytes = toBytes(payload);
          if (handleJetStreamControl(safeSubj, bytes, pubOptions?.replyTo)) return;
          if (tryAppendToMatchingStream(safeSubj, bytes, pubOptions?.headers, pubOptions?.replyTo)) return;
          const count = deliverToSubscribers(safeSubj, bytes, {
            ...(pubOptions?.replyTo !== undefined ? { replyTo: pubOptions.replyTo } : {}),
            ...(pubOptions?.headers ? { headers: pubOptions.headers } : {}),
          });
          if (count === 0 && pubOptions?.replyTo) {
            deliverToSubscribers(pubOptions.replyTo, new Uint8Array(0), {
              statusCode: 503,
              statusText: "No Responders",
            });
          }
        },
        subscribe(subject, handler, subOptions) {
          if (closed) throw new Error("NATS_CONNECTION_CLOSED");
          const safeSubj = assertSafeNatsSubject(subject, true);
          const queueGroup = subOptions?.queueGroup !== undefined
            ? assertSafeQueueGroup(subOptions.queueGroup)
            : undefined;
          const sid = String(nextSid++);
          localSids.add(sid);
          subs.set(sid, {
            sid,
            filter: safeSubj,
            ...(queueGroup !== undefined ? { queueGroup } : {}),
            ...(subOptions?.maxMsgs !== undefined ? { remaining: subOptions.maxMsgs } : {}),
            closed: false,
            handler,
          });
          return {
            sid,
            unsubscribe(maxMsgs?: number) {
              const entry = subs.get(sid);
              if (!entry) return;
              if (maxMsgs === undefined) {
                entry.closed = true;
                subs.delete(sid);
                localSids.delete(sid);
              } else {
                entry.remaining = maxMsgs;
              }
            },
          };
        },
        request(subject, payload, reqOptions) {
          if (closed) return Promise.reject(new Error("NATS_CONNECTION_CLOSED"));
          const safeSubj = assertSafeNatsSubject(subject, false);
          const timeoutMs = reqOptions?.timeoutMs ?? 5_000;
          const allowStatus = reqOptions?.allowStatusMessages ?? false;
          const replySubject = `${inboxPrefix}.${reqCounter++}`;
          return new Promise<NatsInboundMessage>((resolve, reject) => {
            const timer = setTimeout(() => {
              sub.unsubscribe();
              reject(new NatsRequestTimeoutError(safeSubj, timeoutMs));
            }, timeoutMs);
            const sub = client.subscribe(
              replySubject,
              (msg) => {
                clearTimeout(timer);
                if (msg.statusCode === 503 && !allowStatus) {
                  reject(new NatsNoRespondersError(safeSubj));
                  return;
                }
                if (msg.statusCode !== undefined && msg.statusCode >= 400 && !allowStatus) {
                  reject(new Error(`NATS status ${msg.statusCode} on "${safeSubj}"`));
                  return;
                }
                resolve(msg);
              },
              { maxMsgs: 1 },
            );
            try {
              client.publish(safeSubj, payload, {
                replyTo: replySubject,
                ...(reqOptions?.headers ? { headers: reqOptions.headers } : {}),
              });
            } catch (err) {
              clearTimeout(timer);
              sub.unsubscribe();
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        },
        async flush() {
          if (closed) throw new Error("NATS_CONNECTION_CLOSED");
        },
        async close() {
          closed = true;
          for (const sid of localSids) {
            const entry = subs.get(sid);
            if (entry) entry.closed = true;
            subs.delete(sid);
          }
          localSids.clear();
        },
      };
      return client;
    },
  };
}
