/**
 * Bun-native server: Bun.serve with first-class WebSockets. Used automatically
 * when the CLI runs under Bun (including single-binary builds) - same backend,
 * same RealtimeSocketLike contract as the node:http path.
 */
import {
  LiteShapeError,
  type LiteShapeConnectParams,
  type LiteShapeSnapshotMode,
} from '../realtime/shape-engine.js'
import type { SupaliteBackendShape } from './server-shared.js'

export interface ServeOptions {
  port?: number
  host?: string
  /** Optional same-origin request hook. Returning a response short-circuits Lite. */
  beforeRequest?: (request: Request) => Promise<Response | null>
}

export interface ServerHandle {
  readonly port?: number
  stop(closeActiveConnections?: boolean): void | Promise<void>
}

export interface RunningServer {
  server: ServerHandle
  port: number
  url: string
  close: () => Promise<void>
}

/** Per-connection state Bun carries through the websocket lifecycle callbacks. */
type WsData =
  | {
      kind: 'phoenix'
      vsn: string
      session?: { onMessage: (data: string | Uint8Array) => void; onClose: () => void }
    }
  | {
      kind: 'shape'
      shapeParams: LiteShapeConnectParams
      session?: { onMessage: (data: string | Uint8Array) => void; onClose: () => void }
    }

function parseOptionalInt(raw: string | null): number | undefined {
  if (!raw) return undefined
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : undefined
}

function parseSnapshotMode(raw: string | null): LiteShapeSnapshotMode | undefined {
  if (raw === 'auto' || raw === 'always' || raw === 'never') return raw
  return undefined
}

/** Bun equivalent of {@link import('./server.js').serve}; same backend contract. */
export async function serveBun(backend: SupaliteBackendShape, opts: ServeOptions = {}): Promise<RunningServer> {
  const host = opts.host ?? '127.0.0.1'

  const server = Bun.serve<WsData>({
    port: opts.port ?? 54321,
    hostname: host,
    async fetch(req: Request, srv: Bun.Server<WsData>) {
      const url = new URL(req.url)
      if (url.pathname.startsWith('/realtime/v1') && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const shapeMatch = url.pathname.match(/^\/realtime\/v1\/shapes\/([^/]+)\/([^/]+)\/?$/)
        if (shapeMatch) {
          const tenantId = decodeURIComponent(shapeMatch[1]!)
          const shapeKey = decodeURIComponent(shapeMatch[2]!)
          const authz = req.headers.get('authorization')
          const bearer = authz?.toLowerCase().startsWith('bearer ') ? authz.slice(7).trim() : null
          const token =
            url.searchParams.get('apikey')?.trim() ||
            req.headers.get('apikey')?.trim() ||
            bearer ||
            undefined
          try {
            const ctx = await backend.realtime.authorizeShapeUpgrade({
              tenantId,
              shapeKey,
              token,
            })
            const ok = srv.upgrade(req, {
              data: {
                kind: 'shape',
                shapeParams: {
                  tenantId,
                  shapeKey,
                  ctx,
                  offset: parseOptionalInt(url.searchParams.get('offset')),
                  snapshot: parseSnapshotMode(url.searchParams.get('snapshot')),
                  snapshotLimit: parseOptionalInt(url.searchParams.get('snapshot_limit')),
                  chunkSize: parseOptionalInt(url.searchParams.get('chunk_size')),
                },
              },
            })
            if (ok) return undefined
            return new Response('upgrade failed', { status: 400 })
          } catch (err) {
            const status = err instanceof LiteShapeError ? err.status : 401
            const message = err instanceof Error ? err.message : 'Unauthorized'
            return Response.json({ error: message, message }, { status })
          }
        }

        const ok = srv.upgrade(req, {
          data: { kind: 'phoenix', vsn: url.searchParams.get('vsn') ?? '1.0.0' },
        })
        if (ok) return undefined
        return new Response('upgrade failed', { status: 400 })
      }
      // Expose the connecting client's address for rate limiting, stripping any
      // client-supplied value first so the header can't be forged - the node:http
      // server does the same from req.socket.remoteAddress. Without this, a
      // spoofed x-supacloud-lite-remote-addr rotated per request defeats the limiter.
      const headers = new Headers(req.headers)
      headers.delete('x-supacloud-lite-remote-addr')
      const ip = srv.requestIP(req)?.address
      if (ip) headers.set('x-supacloud-lite-remote-addr', ip)
      const request = new Request(req, { headers })
      const hookResponse = await opts.beforeRequest?.(request)
      if (hookResponse) return hookResponse
      return backend.fetch(request)
    },
    websocket: {
      open(ws: { data: WsData; send(d: string | Uint8Array): void; close(c?: number, r?: string): void }) {
        const socketAdapter = {
          send: (data: string | Uint8Array) => ws.send(data),
          close: (code?: number, reason?: string) => ws.close(code, reason),
        }
        if (ws.data.kind === 'shape') {
          ws.data.session = backend.realtime.connectShape(socketAdapter, ws.data.shapeParams)
        } else {
          ws.data.session = backend.realtime.connect(socketAdapter, { vsn: ws.data.vsn })
        }
      },
      message(ws: { data: WsData }, message: string | Uint8Array) {
        ws.data.session?.onMessage(typeof message === 'string' ? message : new Uint8Array(message))
      },
      close(ws: { data: WsData }) {
        ws.data.session?.onClose()
      },
    },
  })

  return {
    server,
    port: server.port ?? opts.port ?? 54321,
    url: `http://${host}:${server.port ?? opts.port ?? 54321}`,
    close: async () => {
      await server.stop(true)
    },
  }
}
