import { verifyJwt } from '../jwt.js'
import type { RequestContext } from '../types.js'
import {
  LiteShapeError,
  type LiteShapeSnapshotMode,
  type LiteShapeStreamEngine,
} from './shape-engine.js'

function parseOptionalInt(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseSnapshotMode(raw: unknown): LiteShapeSnapshotMode | undefined {
  if (raw === 'auto' || raw === 'always' || raw === 'never') return raw
  return undefined
}

async function resolveSubscriberRlsContext(
  req: Request,
  fallbackCtx: RequestContext,
  jwtSecret: string,
  resolveSubscriberToken?: (token: string) => Promise<RequestContext | null>
): Promise<RequestContext> {
  const rawSubJwt = req.headers.get('x-subscriber-jwt')?.trim()
  if (!rawSubJwt) return fallbackCtx

  if (resolveSubscriberToken) {
    const external = await resolveSubscriberToken(rawSubJwt)
    if (!external) throw new LiteShapeError('Invalid X-Subscriber-Jwt', 401)
    return external
  }

  const claims = await verifyJwt(rawSubJwt, jwtSecret)
  if (!claims) {
    throw new LiteShapeError('Invalid X-Subscriber-Jwt', 401)
  }
  const role = typeof claims.role === 'string' && claims.role ? claims.role : 'authenticated'
  return { role, claims }
}

export function isLiteShapeHttpPath(pathname: string): boolean {
  return (
    /^\/api\/tenants\/[^/]+\/shapes(?:\/|$)/.test(pathname) ||
    /^\/realtime\/v1\/shapes\/[^/]+\/[^/]+\/(?:pull|snapshot)\/?$/.test(pathname) ||
    /^\/v1\/projects\/[^/]+\/sync\/(?:shapes|checkpoints)(?:\/|$)/.test(pathname)
  )
}

export async function handleLiteShapeHttpRequest(input: {
  req: Request
  url: URL
  ctx: RequestContext
  shapes: LiteShapeStreamEngine
  jwtSecret: string
  resolveSubscriberToken?: (token: string) => Promise<RequestContext | null>
}): Promise<Response> {
  const { req, url, ctx, shapes, jwtSecret, resolveSubscriberToken } = input
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const method = req.method.toUpperCase()

  try {
    // 1. Gateway control/data-plane routes: /api/tenants/:tenant/shapes...
    const tenantRootMatch = path.match(/^\/api\/tenants\/([^/]+)\/shapes$/)
    if (tenantRootMatch) {
      const tenantId = decodeURIComponent(tenantRootMatch[1]!)
      if (method === 'GET') {
        const list = await shapes.listShapes(tenantId)
        return Response.json({ tenant_id: tenantId, shapes: list })
      }
      if (method === 'POST') {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
        if (!body || typeof body !== 'object') {
          throw new LiteShapeError('Expected JSON body', 400)
        }
        const summary = await shapes.registerShape(tenantId, {
          shape_key: typeof body['shape_key'] === 'string' ? body['shape_key'] : '',
          schema: typeof body['schema'] === 'string' ? body['schema'] : 'public',
          table: typeof body['table'] === 'string' ? body['table'] : '',
          where_eq:
            body['where_eq'] && typeof body['where_eq'] === 'object' && !Array.isArray(body['where_eq'])
              ? (body['where_eq'] as Record<string, unknown>)
              : {},
          columns: Array.isArray(body['columns'])
            ? body['columns'].filter((c): c is string => typeof c === 'string')
            : [],
          max_buffer: typeof body['max_buffer'] === 'number' ? body['max_buffer'] : undefined,
        })
        return Response.json({ tenant_id: tenantId, shape: summary }, { status: 201 })
      }
      return Response.json({ error: 'Method not allowed' }, { status: 405 })
    }

    const tenantItemMatch = path.match(
      /^\/api\/tenants\/([^/]+)\/shapes\/([^/]+)(?:\/(ingest|pull|snapshot))?$/
    )
    if (tenantItemMatch) {
      const tenantId = decodeURIComponent(tenantItemMatch[1]!)
      const shapeKey = decodeURIComponent(tenantItemMatch[2]!)
      const action = tenantItemMatch[3]

      if (!action && method === 'DELETE') {
        const deleted = await shapes.deleteShape(tenantId, shapeKey)
        if (!deleted) {
          throw new LiteShapeError(`Shape '${shapeKey}' not found`, 404)
        }
        return Response.json({ deleted: true, tenant_id: tenantId, shape_key: shapeKey })
      }

      if (action === 'ingest' && method === 'POST') {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
        if (!body || typeof body !== 'object') {
          throw new LiteShapeError('Expected JSON body', 400)
        }
        const rawOp = typeof body['op'] === 'string' ? body['op'].toLowerCase() : 'upsert'
        const op: 'insert' | 'update' | 'upsert' | 'delete' =
          rawOp === 'insert' || rawOp === 'update' || rawOp === 'delete' ? rawOp : 'upsert'
        const key = typeof body['key'] === 'string' ? body['key'] : ''
        if (!key) throw new LiteShapeError('key is required', 400)
        const record =
          body['record'] && typeof body['record'] === 'object' && !Array.isArray(body['record'])
            ? (body['record'] as Record<string, unknown>)
            : {}
        const change = await shapes.ingestDelta(tenantId, shapeKey, { op, key, record })
        return Response.json({ tenant_id: tenantId, shape_key: shapeKey, change })
      }

      if (action === 'pull' && (method === 'GET' || method === 'POST')) {
        const subCtx = await resolveSubscriberRlsContext(req, ctx, jwtSecret, resolveSubscriberToken)
        const result = await shapes.pullShape(tenantId, shapeKey, subCtx, {
          offset: parseOptionalInt(url.searchParams.get('offset')),
          limit: parseOptionalInt(url.searchParams.get('limit')),
          snapshot: parseSnapshotMode(url.searchParams.get('snapshot')),
          snapshot_limit: parseOptionalInt(url.searchParams.get('snapshot_limit')),
          snapshot_cursor: url.searchParams.get('snapshot_cursor'),
          snapshot_id: url.searchParams.get('snapshot_id'),
        })
        return Response.json(result)
      }

      if (action === 'snapshot' && method === 'GET') {
        const subCtx = await resolveSubscriberRlsContext(req, ctx, jwtSecret, resolveSubscriberToken)
        const result = await shapes.snapshotShape(tenantId, shapeKey, subCtx, {
          limit: parseOptionalInt(url.searchParams.get('limit')),
          cursor: url.searchParams.get('cursor'),
          snapshot_id: url.searchParams.get('snapshot_id'),
          chunk_index: parseOptionalInt(url.searchParams.get('chunk_index')),
          filter_value: url.searchParams.get('filter_value'),
        })
        return Response.json(result)
      }

      return Response.json({ error: 'Method not allowed' }, { status: 405 })
    }

    // 2. Direct Realtime Shape HTTP endpoints: /realtime/v1/shapes/:tenant/:shape/(pull|snapshot)
    const rtShapeMatch = path.match(/^\/realtime\/v1\/shapes\/([^/]+)\/([^/]+)\/(pull|snapshot)$/)
    if (rtShapeMatch) {
      const tenantId = decodeURIComponent(rtShapeMatch[1]!)
      const shapeKey = decodeURIComponent(rtShapeMatch[2]!)
      const action = rtShapeMatch[3]!
      const subCtx = await resolveSubscriberRlsContext(req, ctx, jwtSecret, resolveSubscriberToken)

      if (action === 'pull' && (method === 'GET' || method === 'POST')) {
        const body =
          method === 'POST'
            ? ((await req.json().catch(() => ({}))) as Record<string, unknown>)
            : {}
        const result = await shapes.pullShape(tenantId, shapeKey, subCtx, {
          offset:
            typeof body['since_offset'] === 'number'
              ? body['since_offset']
              : parseOptionalInt(url.searchParams.get('offset')),
          limit:
            typeof body['limit'] === 'number'
              ? body['limit']
              : parseOptionalInt(url.searchParams.get('limit')),
          snapshot:
            parseSnapshotMode(body['snapshot']) ??
            parseSnapshotMode(url.searchParams.get('snapshot')),
          snapshot_limit:
            typeof body['snapshot_limit'] === 'number'
              ? body['snapshot_limit']
              : parseOptionalInt(url.searchParams.get('snapshot_limit')),
          snapshot_cursor:
            typeof body['snapshot_cursor'] === 'string'
              ? body['snapshot_cursor']
              : url.searchParams.get('snapshot_cursor'),
          snapshot_id:
            typeof body['snapshot_id'] === 'string'
              ? body['snapshot_id']
              : url.searchParams.get('snapshot_id'),
          filter_value:
            typeof body['filter_value'] === 'string'
              ? body['filter_value']
              : url.searchParams.get('filter_value'),
        })
        return Response.json(result)
      }

      if (action === 'snapshot' && method === 'GET') {
        const result = await shapes.snapshotShape(tenantId, shapeKey, subCtx, {
          limit: parseOptionalInt(url.searchParams.get('limit')),
          cursor: url.searchParams.get('cursor'),
          snapshot_id: url.searchParams.get('snapshot_id'),
          chunk_index: parseOptionalInt(url.searchParams.get('chunk_index')),
          filter_value: url.searchParams.get('filter_value'),
        })
        return Response.json(result)
      }

      return Response.json({ error: 'Method not allowed' }, { status: 405 })
    }

    // 3. SDK `SupaCloudSyncClient` compatible routes: /v1/projects/:ref/sync/...
    const syncCheckpointsMatch = path.match(/^\/v1\/projects\/([^/]+)\/sync\/checkpoints$/)
    if (syncCheckpointsMatch && method === 'POST') {
      const projectRef = decodeURIComponent(syncCheckpointsMatch[1]!)
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
      if (!body || typeof body !== 'object') {
        throw new LiteShapeError('Expected JSON body', 400)
      }
      const ack = await shapes.ackCheckpoint(projectRef, {
        client_id: typeof body['client_id'] === 'string' ? body['client_id'] : '',
        shape_key: typeof body['shape_key'] === 'string' ? body['shape_key'] : '',
        last_cursor: String(body['last_cursor'] ?? '0'),
      })
      return Response.json(ack)
    }

    const syncRootMatch = path.match(/^\/v1\/projects\/([^/]+)\/sync\/shapes$/)
    if (syncRootMatch && method === 'GET') {
      const projectRef = decodeURIComponent(syncRootMatch[1]!)
      const list = await shapes.listShapes(projectRef)
      return Response.json({ project_ref: projectRef, shapes: list })
    }

    const syncItemMatch = path.match(
      /^\/v1\/projects\/([^/]+)\/sync\/shapes\/([^/]+)(?:\/(pull|snapshot))?$/
    )
    if (syncItemMatch) {
      const projectRef = decodeURIComponent(syncItemMatch[1]!)
      const shapeKey = decodeURIComponent(syncItemMatch[2]!)
      const action = syncItemMatch[3]

      if (!action && method === 'PUT') {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
        if (!body || typeof body !== 'object') {
          throw new LiteShapeError('Expected JSON body', 400)
        }
        const columns = Array.isArray(body['columns'])
          ? body['columns'].filter((c): c is string => typeof c === 'string' && c !== '*')
          : []
        const cursorCol =
          typeof body['cursor_column'] === 'string' && body['cursor_column']
            ? body['cursor_column']
            : null
        const deletedCol =
          typeof body['deleted_column'] === 'string' && body['deleted_column']
            ? body['deleted_column']
            : null
        const filterCol =
          typeof body['filter_column'] === 'string' && body['filter_column']
            ? body['filter_column']
            : null
        if (columns.length > 0 && cursorCol && !columns.includes(cursorCol)) {
          columns.push(cursorCol)
        }
        if (columns.length > 0 && deletedCol && !columns.includes(deletedCol)) {
          columns.push(deletedCol)
        }
        const maxBatch =
          typeof body['max_batch_size'] === 'number' ? body['max_batch_size'] : 500
        const summary = await shapes.registerShape(projectRef, {
          shape_key: shapeKey,
          schema: typeof body['schema_name'] === 'string' ? body['schema_name'] : 'public',
          table: typeof body['table_name'] === 'string' ? body['table_name'] : '',
          where_eq:
            body['where_eq'] && typeof body['where_eq'] === 'object' && !Array.isArray(body['where_eq'])
              ? (body['where_eq'] as Record<string, unknown>)
              : {},
          columns,
          max_buffer: Math.max(256, Math.trunc(maxBatch) * 2),
          filter_column: filterCol,
          cursor_column: cursorCol,
          deleted_column: deletedCol,
        })
        return Response.json({ project_ref: projectRef, ...summary })
      }

      if (!action && method === 'DELETE') {
        const deleted = await shapes.deleteShape(projectRef, shapeKey)
        if (!deleted) {
          throw new LiteShapeError(`Sync shape '${shapeKey}' not found`, 404)
        }
        return Response.json({ deleted: true, shape_key: shapeKey })
      }

      if (action === 'pull' && method === 'POST') {
        const subCtx = await resolveSubscriberRlsContext(req, ctx, jwtSecret, resolveSubscriberToken)
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
        const result = await shapes.pullShape(projectRef, shapeKey, subCtx, {
          offset: typeof body['since_offset'] === 'number' ? body['since_offset'] : 0,
          limit: typeof body['limit'] === 'number' ? body['limit'] : undefined,
          snapshot: parseSnapshotMode(body['snapshot']),
          snapshot_limit:
            typeof body['snapshot_limit'] === 'number' ? body['snapshot_limit'] : undefined,
          snapshot_cursor:
            typeof body['snapshot_cursor'] === 'string' ? body['snapshot_cursor'] : null,
          snapshot_id: typeof body['snapshot_id'] === 'string' ? body['snapshot_id'] : null,
          filter_value: typeof body['filter_value'] === 'string' ? body['filter_value'] : null,
        })
        return Response.json(result)
      }

      if (action === 'snapshot' && method === 'GET') {
        const subCtx = await resolveSubscriberRlsContext(req, ctx, jwtSecret, resolveSubscriberToken)
        const result = await shapes.snapshotShape(projectRef, shapeKey, subCtx, {
          limit: parseOptionalInt(url.searchParams.get('limit')),
          cursor: url.searchParams.get('cursor'),
          snapshot_id: url.searchParams.get('snapshot_id'),
          chunk_index: parseOptionalInt(url.searchParams.get('chunk_index')),
          filter_value: url.searchParams.get('filter_value'),
        })
        return Response.json(result)
      }

      return Response.json({ error: 'Method not allowed' }, { status: 405 })
    }

    return Response.json({ error: `Unknown shape sync route: ${path}` }, { status: 404 })
  } catch (err) {
    if (err instanceof LiteShapeError) {
      return Response.json(
        { error: err.message, message: err.message },
        { status: err.status }
      )
    }
    const msg = err instanceof Error ? err.message : String(err)
    return Response.json({ error: msg, message: msg }, { status: 500 })
  }
}
