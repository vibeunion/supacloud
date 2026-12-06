/**
 * Transparent PostgreSQL v3.0 wire-protocol cold-wake proxy.
 *
 * Parses the initial PG startup sequence (handling `SSLRequest` -> `'N'` when
 * plain-TCP upstream is used, extracting `database` & `user` from `StartupMessage`),
 * invokes `ensureProjectAwakeForDirectDb(projectRef)` before opening the upstream
 * socket, and replays buffered startup bytes seamlessly so `psql`, `pg`, `postgres.js`,
 * and Prisma/Drizzle clients wake sleeping projects transparently.
 */
import { readFileSync } from "node:fs";
import * as net from "node:net";
import * as tls from "node:tls";
import { logger } from "../utils/logger";
import { ensureProjectAwakeForDirectDb } from "./scale-to-zero-runtime";

const PG_SSL_REQUEST_CODE = 80_877_103;
const PG_CANCEL_REQUEST_CODE = 80_877_102;
const PG_PROTOCOL_V3_CODE = 196_608;
const MAX_STARTUP_PACKET_BYTES = 16_384;
const MAX_PENDING_BYTES = 1024 * 1024;

export type ParsedPgStartupPacket =
  | { readonly kind: "incomplete" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "ssl_request"; readonly packetLength: 8 }
  | { readonly kind: "cancel_request"; readonly packetLength: number; readonly pid: number; readonly secretKey: number }
  | {
      readonly kind: "startup";
      readonly packetLength: number;
      readonly database: string | null;
      readonly user: string | null;
      readonly parameters: Readonly<Record<string, string>>;
    };

export function parsePgStartupPacket(buffer: Uint8Array): ParsedPgStartupPacket {
  if (buffer.byteLength < 8) {
    return { kind: "incomplete" };
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const packetLength = view.getInt32(0, false);
  if (packetLength < 8 || packetLength > MAX_STARTUP_PACKET_BYTES) {
    return { kind: "invalid", reason: `Invalid PG startup packet length: ${packetLength}` };
  }
  if (buffer.byteLength < packetLength) {
    return { kind: "incomplete" };
  }

  const code = view.getInt32(4, false);
  if (code === PG_SSL_REQUEST_CODE && packetLength === 8) {
    return { kind: "ssl_request", packetLength: 8 };
  }
  if (code === PG_CANCEL_REQUEST_CODE && packetLength >= 16) {
    return {
      kind: "cancel_request",
      packetLength,
      pid: view.getInt32(8, false),
      secretKey: view.getInt32(12, false),
    };
  }
  if (code !== PG_PROTOCOL_V3_CODE) {
    return { kind: "invalid", reason: `Unsupported PG protocol code: ${code}` };
  }

  const decoder = new TextDecoder("utf-8");
  const body = buffer.subarray(8, packetLength);
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < body.byteLength; i += 1) {
    if (body[i] === 0) {
      parts.push(decoder.decode(body.subarray(start, i)));
      start = i + 1;
    }
  }

  const parameters: Record<string, string> = {};
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const key = parts[i];
    const value = parts[i + 1];
    if (!key) break;
    parameters[key] = value ?? "";
  }

  return {
    kind: "startup",
    packetLength,
    database: parameters.database ?? null,
    user: parameters.user ?? null,
    parameters,
  };
}

export function encodePgStartupPacket(parameters: Readonly<Record<string, string>>): Buffer {
  const entries = Object.entries(parameters);
  const pairs: Buffer[] = [];
  for (const [k, v] of entries) {
    pairs.push(Buffer.from(`${k}\0${v}\0`, "utf8"));
  }
  pairs.push(Buffer.from([0]));
  const body = Buffer.concat(pairs);
  const header = Buffer.alloc(8);
  header.writeInt32BE(8 + body.byteLength, 0);
  header.writeInt32BE(PG_PROTOCOL_V3_CODE, 4);
  return Buffer.concat([header, body]);
}

export function encodePgSslRequestPacket(): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeInt32BE(8, 0);
  buf.writeInt32BE(PG_SSL_REQUEST_CODE, 4);
  return buf;
}

export function encodePgErrorResponse(sqlstate: string, message: string): Buffer {
  const safeState = /^[0-9A-Z]{5}$/.test(sqlstate) ? sqlstate : "57P03";
  const fields = Buffer.concat([
    Buffer.from(`SERROR\0`, "utf8"),
    Buffer.from(`VERROR\0`, "utf8"),
    Buffer.from(`C${safeState}\0`, "utf8"),
    Buffer.from(`M${message.replace(/\0/g, " ")}\0`, "utf8"),
    Buffer.from([0]),
  ]);
  const header = Buffer.alloc(5);
  header.write("E", 0, "ascii");
  header.writeInt32BE(4 + fields.byteLength, 1);
  return Buffer.concat([header, fields]);
}

type ProxySocketData = {
  peer?: Bun.Socket<ProxySocketData>;
  pending: Buffer[];
  pendingBytes: number;
  startupBuffer: Buffer;
  handshaken: boolean;
  connecting: boolean;
  resumeOnDrain?: Bun.Socket<ProxySocketData>;
  closed: boolean;
};

function makeSocketData(): ProxySocketData {
  return {
    pending: [],
    pendingBytes: 0,
    startupBuffer: Buffer.alloc(0),
    handshaken: false,
    connecting: false,
    closed: false,
  };
}

function closePair(socket: Bun.Socket<ProxySocketData>): void {
  if (socket.data.closed) return;
  socket.data.closed = true;
  const peer = socket.data.peer;
  socket.data.peer = undefined;
  try { socket.terminate(); } catch { /* already closed */ }
  if (peer && !peer.data.closed) {
    peer.data.peer = undefined;
    peer.data.closed = true;
    try { peer.terminate(); } catch { /* already closed */ }
  }
}

function forwardChunk(source: Bun.Socket<ProxySocketData>, target: Bun.Socket<ProxySocketData>, chunk: Buffer): void {
  if (source.data.closed || target.data.closed) return;
  const written = target.write(chunk);
  if (written < chunk.byteLength) {
    const offset = Math.max(0, written);
    target.data.pending.push(Buffer.from(chunk.subarray(offset)));
    target.data.pendingBytes += chunk.byteLength - offset;
    target.data.resumeOnDrain = source;
    source.pause();
    if (target.data.pendingBytes > MAX_PENDING_BYTES) closePair(source);
  }
}

function flushPending(target: Bun.Socket<ProxySocketData>): void {
  while (!target.data.closed && target.data.pending.length > 0) {
    const chunk = target.data.pending.shift()!;
    target.data.pendingBytes -= chunk.byteLength;
    const written = target.write(chunk);
    if (written < chunk.byteLength) {
      const offset = Math.max(0, written);
      const remainder = Buffer.from(chunk.subarray(offset));
      target.data.pending.unshift(remainder);
      target.data.pendingBytes += remainder.byteLength;
      return;
    }
  }
  const source = target.data.resumeOnDrain;
  target.data.resumeOnDrain = undefined;
  source?.resume();
}

export async function defaultResolveProjectRefFromDatabase(
  database: string | null,
  user: string | null,
): Promise<string | null> {
  if (!database) return null;
  if (database.startsWith("supa_") && database.length > 5) {
    return database.slice(5);
  }
  try {
    const { sql } = await import("../db");
    const rows = await sql<{ ref: string }[]>`
      SELECT ref FROM projects
      WHERE deleted_at IS NULL AND (db_name = ${database} OR (${user ?? ""} <> '' AND db_user = ${user ?? ""}))
      LIMIT 1
    `;
    return rows[0]?.ref ?? null;
  } catch {
    return null;
  }
}

export interface PgWakeProxyTlsOptions {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string;
  readonly requireTls?: boolean;
}

export interface PgWakeProxyOptions {
  readonly bindHost?: string;
  readonly listenPort: number;
  readonly upstreamHost: string;
  readonly upstreamPort: number;
  readonly tls?: PgWakeProxyTlsOptions;
  readonly resolveProjectRef?: (database: string | null, user: string | null) => Promise<string | null>;
  readonly onBeforeConnect?: (projectRef: string) => Promise<{ allowed: boolean; reason?: string }>;
}

export class PgWakeProxy {
  private listener: Bun.TCPSocketListener<ProxySocketData> | null = null;
  private tlsNetServer: net.Server | null = null;
  private boundTlsPort: number | null = null;
  private readonly resolveRef: (database: string | null, user: string | null) => Promise<string | null>;
  private readonly wakeProject: (projectRef: string) => Promise<{ allowed: boolean; reason?: string }>;

  constructor(private readonly options: PgWakeProxyOptions) {
    this.resolveRef = options.resolveProjectRef ?? defaultResolveProjectRefFromDatabase;
    this.wakeProject = options.onBeforeConnect ?? ensureProjectAwakeForDirectDb;
  }

  get port(): number | null {
    return this.boundTlsPort ?? this.listener?.port ?? null;
  }

  async startAsync(): Promise<number> {
    if (!this.options.tls) {
      return this.start();
    }
    if (this.tlsNetServer && this.boundTlsPort !== null) {
      return this.boundTlsPort;
    }
    const tlsConfig = this.options.tls;
    const server = net.createServer((rawSocket) => {
      this.handleNodeTlsConnection(rawSocket, tlsConfig);
    });
    this.tlsNetServer = server;
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once("error", rejectPromise);
      server.listen(this.options.listenPort, this.options.bindHost ?? "127.0.0.1", () => {
        server.off("error", rejectPromise);
        resolvePromise();
      });
    });
    const addr = server.address();
    this.boundTlsPort = addr && typeof addr === "object" ? addr.port : this.options.listenPort;
    return this.boundTlsPort;
  }

  start(): number {
    if (this.options.tls) {
      if (!this.tlsNetServer) {
        void this.startAsync().catch((error) => {
          logger.error("[PgWakeProxy] Failed to bind TLS listener", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      return this.boundTlsPort ?? this.options.listenPort;
    }
    if (this.listener) return this.listener.port;
    const listener = Bun.listen<ProxySocketData>({
      hostname: this.options.bindHost ?? "127.0.0.1",
      port: this.options.listenPort,
      exclusive: true,
      data: makeSocketData(),
      socket: {
        open: (client) => {
          client.data = makeSocketData();
        },
        data: (client, raw) => {
          const chunk = Buffer.from(raw);
          if (client.data.handshaken && client.data.peer) {
            forwardChunk(client, client.data.peer, chunk);
            return;
          }
          if (client.data.connecting) {
            client.data.startupBuffer = Buffer.concat([client.data.startupBuffer, chunk]);
            if (client.data.startupBuffer.byteLength > MAX_PENDING_BYTES) closePair(client);
            return;
          }

          client.data.startupBuffer = Buffer.concat([client.data.startupBuffer, chunk]);
          if (client.data.startupBuffer.byteLength > MAX_STARTUP_PACKET_BYTES) {
            client.write(encodePgErrorResponse("08P01", "Startup packet exceeds maximum length"));
            closePair(client);
            return;
          }

          void this.handleStartupBuffer(client);
        },
        drain: flushPending,
        close: closePair,
        error: closePair,
        end: closePair,
        binaryType: "buffer",
      },
    });
    this.listener = listener;
    return listener.port;
  }

  private async handleStartupBuffer(client: Bun.Socket<ProxySocketData>): Promise<void> {
    if (client.data.closed || client.data.connecting || client.data.handshaken) return;

    const parsed = parsePgStartupPacket(client.data.startupBuffer);
    if (parsed.kind === "incomplete") return;

    if (parsed.kind === "invalid") {
      client.write(encodePgErrorResponse("08P01", parsed.reason));
      closePair(client);
      return;
    }

    if (parsed.kind === "ssl_request") {
      client.data.startupBuffer = client.data.startupBuffer.subarray(parsed.packetLength);
      client.write(Buffer.from("N", "ascii"));
      if (client.data.startupBuffer.byteLength > 0) {
        await this.handleStartupBuffer(client);
      }
      return;
    }

    client.data.connecting = true;
    try {
      if (parsed.kind === "startup") {
        const projectRef = await this.resolveRef(parsed.database, parsed.user);
        if (projectRef) {
          const decision = await this.wakeProject(projectRef);
          if (!decision.allowed) {
            if (!client.data.closed) {
              client.write(
                encodePgErrorResponse(
                  "57P03",
                  `Project '${projectRef}' cannot accept direct database connections (${decision.reason ?? "sleeping"})`,
                ),
              );
              closePair(client);
            }
            return;
          }
        }
      }

      if (client.data.closed) return;

      const upstream = await Bun.connect<ProxySocketData>({
        hostname: this.options.upstreamHost,
        port: this.options.upstreamPort,
        data: makeSocketData(),
        socket: {
          open: (up) => {
            up.data.peer = client;
            up.data.handshaken = true;
            client.data.peer = up;
            client.data.handshaken = true;
            client.data.connecting = false;
            const buffered = client.data.startupBuffer;
            client.data.startupBuffer = Buffer.alloc(0);
            if (buffered.byteLength > 0) {
              forwardChunk(client, up, buffered);
            }
          },
          data: (up, data) => {
            if (up.data.peer) forwardChunk(up, up.data.peer, Buffer.from(data));
          },
          drain: flushPending,
          close: closePair,
          error: closePair,
          connectError: closePair,
          end: closePair,
          binaryType: "buffer",
        },
      });
      void upstream;
    } catch (error) {
      if (!client.data.closed) {
        client.write(
          encodePgErrorResponse(
            "57P03",
            error instanceof Error ? error.message : "Database wake proxy failed",
          ),
        );
        closePair(client);
      }
    }
  }

  private handleNodeTlsConnection(rawSocket: net.Socket, tlsConfig: PgWakeProxyTlsOptions): void {
    let preTlsBuf = Buffer.alloc(0);
    let upgraded = false;

    const cleanupError = () => {
      try { rawSocket.destroy(); } catch { /* ignore */ }
    };
    rawSocket.on("error", cleanupError);

    const onPreTlsData = (chunk: Buffer) => {
      if (upgraded) return;
      preTlsBuf = Buffer.concat([preTlsBuf, chunk]);
      if (preTlsBuf.byteLength > MAX_STARTUP_PACKET_BYTES) {
        rawSocket.write(encodePgErrorResponse("08P01", "Startup packet exceeds maximum length"));
        rawSocket.destroy();
        return;
      }

      const parsed = parsePgStartupPacket(preTlsBuf);
      if (parsed.kind === "incomplete") return;

      rawSocket.off("data", onPreTlsData);
      if (parsed.kind === "ssl_request") {
        upgraded = true;
        const trailingPlain = preTlsBuf.subarray(parsed.packetLength);
        preTlsBuf = Buffer.alloc(0);
        rawSocket.write(Buffer.from("S", "ascii"), () => {
          const tlsSocket = new tls.TLSSocket(rawSocket, {
            isServer: true,
            key: tlsConfig.key,
            cert: tlsConfig.cert,
            ...(tlsConfig.ca ? { ca: tlsConfig.ca } : {}),
          });
          if (trailingPlain.byteLength > 0) {
            tlsSocket.unshift(trailingPlain);
          }
          this.handleNodeStartupStream(tlsSocket);
        });
        return;
      }

      if (tlsConfig.requireTls) {
        rawSocket.write(encodePgErrorResponse("08P01", "SSL connection is required"));
        rawSocket.destroy();
        return;
      }

      // Allow plain startup when requireTls is false.
      rawSocket.pause();
      rawSocket.unshift(preTlsBuf);
      preTlsBuf = Buffer.alloc(0);
      this.handleNodeStartupStream(rawSocket);
      rawSocket.resume();
    };

    rawSocket.on("data", onPreTlsData);
  }

  private handleNodeStartupStream(clientStream: net.Socket | tls.TLSSocket): void {
    let startupBuf = Buffer.alloc(0);
    let handshaken = false;
    let connecting = false;
    let upstream: net.Socket | null = null;

    const destroyBoth = () => {
      try { clientStream.destroy(); } catch { /* ignore */ }
      try { upstream?.destroy(); } catch { /* ignore */ }
    };

    clientStream.on("error", destroyBoth);
    clientStream.on("close", () => {
      try { upstream?.destroy(); } catch { /* ignore */ }
    });

    const onStreamData = async (chunk: Buffer) => {
      if (handshaken && upstream) {
        upstream.write(chunk);
        return;
      }
      startupBuf = Buffer.concat([startupBuf, chunk]);
      if (connecting) return;
      if (startupBuf.byteLength > MAX_STARTUP_PACKET_BYTES) {
        clientStream.write(encodePgErrorResponse("08P01", "Startup packet exceeds maximum length"));
        destroyBoth();
        return;
      }

      const parsed = parsePgStartupPacket(startupBuf);
      if (parsed.kind === "incomplete") return;
      if (parsed.kind === "invalid" || parsed.kind === "ssl_request") {
        clientStream.write(encodePgErrorResponse("08P01", "Unexpected packet in PG startup sequence"));
        destroyBoth();
        return;
      }

      connecting = true;
      try {
        if (parsed.kind === "startup") {
          const projectRef = await this.resolveRef(parsed.database, parsed.user);
          if (projectRef) {
            const decision = await this.wakeProject(projectRef);
            if (!decision.allowed) {
              clientStream.write(
                encodePgErrorResponse(
                  "57P03",
                  `Project '${projectRef}' cannot accept direct database connections (${decision.reason ?? "sleeping"})`,
                ),
              );
              destroyBoth();
              return;
            }
          }
        }

        const up = net.createConnection({
          host: this.options.upstreamHost,
          port: this.options.upstreamPort,
        });
        upstream = up;
        up.on("error", destroyBoth);
        up.on("close", destroyBoth);
        up.on("connect", () => {
          handshaken = true;
          connecting = false;
          const buffered = startupBuf;
          startupBuf = Buffer.alloc(0);
          if (buffered.byteLength > 0) up.write(buffered);
        });
        up.on("data", (data) => {
          if (!clientStream.destroyed) clientStream.write(data);
        });
      } catch (error) {
        if (!clientStream.destroyed) {
          clientStream.write(
            encodePgErrorResponse(
              "57P03",
              error instanceof Error ? error.message : "Database wake proxy failed",
            ),
          );
        }
        destroyBoth();
      }
    };

    clientStream.on("data", (chunk: Buffer) => {
      void onStreamData(chunk);
    });
  }

  stop(): void {
    if (this.listener) {
      this.listener.stop(true);
      this.listener = null;
    }
    if (this.tlsNetServer) {
      this.tlsNetServer.close();
      this.tlsNetServer = null;
      this.boundTlsPort = null;
    }
  }
}

let activePgWakeProxy: PgWakeProxy | null = null;

export function startConfiguredPgWakeProxy(): PgWakeProxy | null {
  const rawPort = process.env["PG_WAKE_PROXY_PORT"]?.trim();
  if (!rawPort) return null;
  const listenPort = Number(rawPort);
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
    logger.warn(`[PgWakeProxy] Invalid PG_WAKE_PROXY_PORT=${rawPort}; skipping startup`);
    return null;
  }
  const dbUrl = process.env["DATABASE_URL"];
  let upstreamHost = process.env["PG_WAKE_PROXY_UPSTREAM_HOST"] || "127.0.0.1";
  let upstreamPort = Number(process.env["PG_WAKE_PROXY_UPSTREAM_PORT"] || 5432);
  if (dbUrl && !process.env["PG_WAKE_PROXY_UPSTREAM_HOST"]) {
    try {
      const parsed = new URL(dbUrl);
      if (parsed.hostname) upstreamHost = parsed.hostname;
      if (parsed.port) upstreamPort = Number(parsed.port);
    } catch {
      // Keep fallback upstream host/port.
    }
  }
  const certFile = process.env["PG_WAKE_PROXY_TLS_CERT_FILE"]?.trim();
  const keyFile = process.env["PG_WAKE_PROXY_TLS_KEY_FILE"]?.trim();
  const caFile = process.env["PG_WAKE_PROXY_TLS_CA_FILE"]?.trim();
  let tlsOptions: PgWakeProxyTlsOptions | undefined;
  if (certFile && keyFile) {
    try {
      tlsOptions = {
        cert: readFileSync(certFile, "utf8"),
        key: readFileSync(keyFile, "utf8"),
        ...(caFile ? { ca: readFileSync(caFile, "utf8") } : {}),
        requireTls: process.env["PG_WAKE_PROXY_REQUIRE_TLS"] === "true",
      };
    } catch (error) {
      logger.warn("[PgWakeProxy] Failed to read TLS cert/key files; falling back to plain TCP", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const bindHost = process.env["PG_WAKE_PROXY_HOST"] || "127.0.0.1";
  activePgWakeProxy = new PgWakeProxy({ bindHost, listenPort, upstreamHost, upstreamPort, tls: tlsOptions });
  const bound = activePgWakeProxy.start();
  logger.info(`[PgWakeProxy] Listening on ${bindHost}:${bound} (${tlsOptions ? "STARTTLS" : "TCP"}) -> ${upstreamHost}:${upstreamPort}`);
  return activePgWakeProxy;
}

export function stopConfiguredPgWakeProxy(): void {
  activePgWakeProxy?.stop();
  activePgWakeProxy = null;
}
