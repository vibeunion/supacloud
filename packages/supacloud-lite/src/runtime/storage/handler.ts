/**
 * storage-api-compatible endpoints (/storage/v1/*) for supabase-js's
 * StorageClient. Object metadata lives in storage.objects (RLS enforced
 * through the request role); bytes live behind a StorageDriver.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Database } from '../db/database.js'
import { signJwt, verifyJwt } from '../jwt.js'
import {
  imageTransformToSearchParams,
  parseImageTransform,
  transformImage,
  imageTransformInputTooLarge,
  resolveImageTransformLimits,
  type ImageTransformLimits,
  type ImageTransformRequestOptions,
  type ImageTransformResult,
} from './image-transform.js'
import { ImageTransformCache, imageTransformCacheKey } from './image-transform-cache.js'
import type { BucketSeed, RequestContext, StorageDriver } from '../types.js'
import { SUPACLOUD_LITE_VERSION } from '../../version.js'

/** Construction options for {@link StorageHandler}. */
export interface StorageConfig {
  /** secret used to sign and verify signed download/upload URL tokens */
  jwtSecret: string
  /** default per-bucket byte limit applied when a bucket sets none (config.toml storage.file_size_limit) */
  defaultFileSizeLimit?: number
  imageTransformLimits?: ImageTransformLimits
  /** sink for progress/warning lines (e.g. image-transform no-op); no-op when omitted */
  log?: (message: string) => void
}

/** Upper bound on signed-URL lifetime (seconds) - 7 days, matching Supabase's practical max. */
const MAX_SIGNED_URL_EXPIRY = 7 * 24 * 60 * 60

/** Clamp a client-supplied `expiresIn` to a positive value within the allowed maximum. */
function clampExpiry(expiresIn: number): number {
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) return 3600
  return Math.min(Math.floor(expiresIn), MAX_SIGNED_URL_EXPIRY)
}

/**
 * Reject object keys that could escape their bucket namespace or diverge between
 * the metadata row and the on-disk path. Returns an error string, or null when
 * the key is safe.
 */
export function invalidObjectKey(key: string): string | null {
  if (!key) return 'object key is required'
  if (key.length > 1024) return 'object key too long'
  if (key.includes('\0')) return 'object key contains a null byte'
  if (key.startsWith('/') || key.startsWith('\\')) return 'object key must be relative'
  if (key.includes('\\')) return 'object key must not contain backslashes'
  const segments = key.split('/')
  if (segments.some((s) => s === '..' || s === '.')) return 'object key must not contain . or .. segments'
  return null
}

const LEGACY_OWNER_UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

interface StorageObjectOwnership {
  legacyOwner: string | null
  ownerId: string | null
}

function storageObjectOwnership(ctx: RequestContext): StorageObjectOwnership {
  const ownerId = typeof ctx.claims?.sub === 'string' ? ctx.claims.sub : null
  // Current Storage accepts arbitrary text subjects; only mirror UUID subjects
  // into the deprecated owner column used by legacy policies.
  const legacyOwner = ownerId !== null && LEGACY_OWNER_UUID_PATTERN.test(ownerId) ? ownerId : null
  return { legacyOwner, ownerId }
}

interface ObjectRow {
  id: string
  bucket_id: string
  name: string
  owner: string | null
  version: string | null
  metadata: Record<string, unknown> | null
  created_at: Date | string | null
  updated_at: Date | string | null
  last_accessed_at: Date | string | null
}

interface BucketRow {
  id: string
  name: string
  public: boolean
  file_size_limit: number | string | null
  allowed_mime_types: string[] | null
  created_at: Date | string | null
  updated_at: Date | string | null
}

function storageError(status: number, error: string, message: string): Response {
  return json(status, { statusCode: String(status), error, message })
}

/**
 * Raised when an object write is denied by storage.objects RLS. Callers map
 * this to a 403 with an actionable hint, because the raw Postgres message
 * ("new row violates row-level security policy") does not tell the developer
 * that their project is missing a storage.objects policy.
 */
const RLS_POLICY_HINT =
  'Upload denied by storage.objects RLS. Create a policy in supabase/migrations, e.g. ' +
  '`create policy "objects insert" on storage.objects for insert to authenticated with check (bucket_id = \'<bucket>\');`. ' +
  'Without a policy, RLS blocks every write by default.'

class RlsPolicyError extends Error {
  constructor(public override cause: unknown) {
    super('storage.objects row-level security policy denied the write')
    this.name = 'RlsPolicyError'
  }
}

function rlsDeniedResponse(): Response {
  return storageError(403, 'Unauthorized', RLS_POLICY_HINT)
}

function isRlsDenied(error: unknown): boolean {
  if (!error) return false
  const pg = error as { code?: string; message?: string }
  if (pg.code === '42501') return true
  if (error instanceof Error && /row-level security|permission denied/i.test(error.message)) return true
  return false
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function iso(v: Date | string | null): string | null {
  if (v === null || v === undefined) return null
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString()
}

/** Content types a browser will render and that can execute script in-origin. */
function isRenderableActiveType(contentType: string): boolean {
  const t = contentType.split(';')[0].trim().toLowerCase()
  return (
    t === 'text/html' ||
    t === 'application/xhtml+xml' ||
    t === 'image/svg+xml' ||
    t === 'application/xml' ||
    t === 'text/xml'
  )
}

/** In-flight resumable (TUS) upload, held in memory until the last chunk. */
interface TusUpload {
  bucketId: string
  key: string
  contentType: string
  contentEncoding?: string
  cacheControl: string
  upsert: boolean
  length: number
  offset: number
  chunks: Uint8Array[]
  ctx: RequestContext
  completedAt?: number
}

const TUS_VERSION = '1.0.0'
const DEFAULT_FILE_SIZE_LIMIT = 1024 * 1024 * 1024
const MULTIPART_OVERHEAD_LIMIT = 2 * 1024 * 1024
const MAX_CONCURRENT_TUS_UPLOADS = 4
const MAX_COMPLETED_TUS_UPLOADS = 64
const COMPLETED_TUS_RETENTION_MS = 60 * 60 * 1000
const PREFLIGHT_ROLLBACK = Symbol('storage-preflight-rollback')
const INTERNAL_STORAGE_BUCKET = '.supacloud-lite'
const OBJECT_VERSION_PREFIX = 'v2-'

/** Routes /storage/v1/* requests to bucket and object operations. */
export class StorageHandler {
  private tusUploads = new Map<string, TusUpload>()
  private mutationTail = Promise.resolve()
  private imageTransforms = new ImageTransformCache()
  private readonly transformLimits: Required<ImageTransformLimits>

  constructor(
    private db: Database,
    private driver: StorageDriver,
    private config: StorageConfig
  ) {
    this.transformLimits = resolveImageTransformLimits(config.imageTransformLimits)
  }

  /** Create the given buckets if they don't already exist (config.toml storage.buckets.*). */
  async ensureBuckets(buckets: BucketSeed[]): Promise<void> {
    for (const b of buckets) {
      if (isInternalStorageBucket(b.id)) {
        throw new Error(`storage bucket id ${INTERNAL_STORAGE_BUCKET} is reserved for internal object versions`)
      }
      await this.db.query(
        `insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
         values ($1, $1, $2, $3, $4) on conflict (id) do nothing`,
        [b.id, b.public, b.fileSizeLimit ?? this.config.defaultFileSizeLimit ?? null, b.allowedMimeTypes]
      )
    }
  }

  /** Entry point: match the path to a bucket/object endpoint and map thrown errors to storage-api responses. */
  async handle(req: Request, ctx: RequestContext, url: URL): Promise<Response> {
    const rest = url.pathname.replace(/^\/storage\/v1\/?/, '').replace(/\/+$/, '')
    const method = req.method.toUpperCase()

    try {
      // ── service status and Prometheus metrics ──
      if (rest === 'status' && method === 'GET') {
        return json(200, { status: 'ok', name: 'supacloud-lite-storage', version: SUPACLOUD_LITE_VERSION })
      }
      if (rest === 'metrics' && method === 'GET') return await this.metrics(ctx)

      // ── buckets ──
      if (rest === 'bucket' && method === 'POST') return await this.createBucket(req, ctx)
      if (rest === 'bucket' && method === 'GET') return await this.listBuckets()
      const bucketMatch = rest.match(/^bucket\/([^/]+)$/)
      if (bucketMatch && method === 'GET') return await this.getBucket(dec(bucketMatch[1]))
      if (bucketMatch && method === 'PUT') return await this.updateBucket(req, ctx, dec(bucketMatch[1]))
      if (bucketMatch && method === 'DELETE') return await this.deleteBucket(ctx, dec(bucketMatch[1]))
      const emptyMatch = rest.match(/^bucket\/([^/]+)\/empty$/)
      if (emptyMatch && method === 'POST') {
        return await this.withMutation(() => this.emptyBucket(ctx, dec(emptyMatch[1])))
      }

      // ── objects ──
      const parts = rest.split('/').map(dec)

      // ── resumable (TUS) uploads: /upload/resumable[/:id] ──
      if (parts[0] === 'upload' && parts[1] === 'resumable') {
        return await this.withMutation(() => this.handleTus(req, ctx, url, parts.slice(2).join('/'), method))
      }

      // ── image transforms: /render/image/{authenticated,public,sign}/:bucket/:path ──
      if (parts[0] === 'render' && parts[1] === 'image' && parts.length >= 5) {
        const kind = parts[2]
        const bucket = parts[3]
        const key = parts.slice(4).join('/')
        if (kind === 'public' && (method === 'GET' || method === 'HEAD')) {
          const source = await this.loadPublicObject(bucket, key)
          if (source instanceof Response) return source
          return await this.transformImageResponse(source, url, method === 'HEAD')
        }
        if (kind === 'authenticated' && (method === 'GET' || method === 'HEAD')) {
          const source = await this.loadAuthenticatedObject(ctx, bucket, key)
          if (source instanceof Response) return source
          return await this.transformImageResponse(source, url, method === 'HEAD')
        }
        if (kind === 'sign' && method === 'GET') {
          const source = await this.loadSignedObject(url, bucket, key)
          if (source instanceof Response) return source
          return await this.transformImageResponse(source, url, false)
        }
        return storageError(404, 'not_found', `unknown render endpoint: ${rest}`)
      }

      // ── PDF transforms: /render/pdf/meta/{authenticated,public,sign}/:bucket/:path & /render/pdf/{authenticated,public,sign}/:bucket/:path ──
      if (parts[0] === 'render' && parts[1] === 'pdf' && parts.length >= 5) {
        if (parts[2] === 'meta' && parts.length >= 6) {
          const kind = parts[3]
          const bucket = parts[4]
          const key = parts.slice(5).join('/')
          const source = await this.resolveRenderObject(ctx, url, kind, bucket, key, method)
          if (source instanceof Response) return source
          if (!source) return storageError(404, 'not_found', `unknown render endpoint: ${rest}`)
          return await this.renderPdfMetaResponse(source, method === 'HEAD')
        }
        const kind = parts[2]
        const bucket = parts[3]
        const key = parts.slice(4).join('/')
        const source = await this.resolveRenderObject(ctx, url, kind, bucket, key, method)
        if (source instanceof Response) return source
        if (!source) return storageError(404, 'not_found', `unknown render endpoint: ${rest}`)
        return await this.renderPdfPageResponse(source, url, method === 'HEAD')
      }

      // ── video transforms: /render/video/{meta,frame}/{authenticated,public,sign}/:bucket/:path ──
      if (parts[0] === 'render' && parts[1] === 'video' && parts.length >= 6) {
        const subRoute = parts[2]
        const kind = parts[3]
        const bucket = parts[4]
        const key = parts.slice(5).join('/')
        if (subRoute !== 'meta' && subRoute !== 'frame') {
          return storageError(404, 'not_found', `unknown render endpoint: ${rest}`)
        }
        const source = await this.resolveRenderObject(ctx, url, kind, bucket, key, method)
        if (source instanceof Response) return source
        if (!source) return storageError(404, 'not_found', `unknown render endpoint: ${rest}`)
        if (subRoute === 'meta') {
          return await this.renderVideoMetaResponse(source, method === 'HEAD')
        }
        return await this.renderVideoFrameResponse(source, url, method === 'HEAD')
      }

      if (parts[0] !== 'object') return storageError(404, 'not_found', `unknown storage endpoint: ${rest}`)

      if (parts[1] === 'move' && method === 'POST') {
        return await this.withMutation(() => this.moveOrCopy(req, ctx, 'move'))
      }
      if (parts[1] === 'copy' && method === 'POST') {
        return await this.withMutation(() => this.moveOrCopy(req, ctx, 'copy'))
      }

      if (parts[1] === 'list' && parts.length === 3 && method === 'POST') {
        return await this.listObjects(req, ctx, parts[2])
      }
      if (parts[1] === 'public' && parts.length >= 4 && (method === 'GET' || method === 'HEAD')) {
        return await this.downloadPublic(parts[2], parts.slice(3).join('/'), method === 'HEAD')
      }
      if (parts[1] === 'authenticated' && parts.length >= 4 && (method === 'GET' || method === 'HEAD')) {
        return await this.download(ctx, parts[2], parts.slice(3).join('/'), method === 'HEAD')
      }
      if (parts[1] === 'sign' && parts.length === 3 && method === 'POST') {
        return await this.signUrls(req, ctx, parts[2])
      }
      if (parts[1] === 'sign' && parts.length >= 4 && method === 'POST') {
        return await this.signUrl(req, ctx, parts[2], parts.slice(3).join('/'))
      }
      if (parts[1] === 'sign' && parts.length >= 4 && method === 'GET') {
        return await this.redeemSignedUrl(url, parts[2], parts.slice(3).join('/'))
      }
      if (parts[1] === 'upload' && parts[2] === 'sign' && parts.length >= 5) {
        const bucket = parts[3]
        const key = parts.slice(4).join('/')
        if (method === 'POST') return await this.signUploadUrl(ctx, bucket, key)
        if (method === 'PUT') return await this.redeemSignedUpload(req, url, bucket, key)
      }
      if (parts[1] === 'info' && parts.length >= 4 && method === 'GET') {
        return await this.objectInfo(ctx, parts[2], parts.slice(3).join('/'))
      }

      // plain /object/:bucket[/:path...]
      const bucket = parts[1]
      const key = parts.slice(2).join('/')
      if (key === '' && method === 'DELETE') {
        return await this.withMutation(() => this.removeObjects(req, ctx, bucket))
      }
      if (key !== '') {
        if (method === 'POST' || method === 'PUT') {
          return await this.withMutation(() => this.upload(req, ctx, bucket, key))
        }
        if (method === 'GET' || method === 'HEAD') return await this.download(ctx, bucket, key, method === 'HEAD')
        if (method === 'DELETE') return await this.withMutation(() => this.removeOne(ctx, bucket, key))
      }
      return storageError(404, 'not_found', `unknown storage endpoint: ${rest}`)
    } catch (e) {
      if (e instanceof StorageValidationError) {
        return storageError(400, 'InvalidRequest', e.message)
      }
      const pg = e as { code?: string; message?: string }
      if (pg.code === '42501') {
        return storageError(403, 'Unauthorized', pg.message ?? 'new row violates row-level security policy')
      }
      const msg = e instanceof Error ? e.message : String(e)
      return storageError(500, 'internal', msg)
    }
  }

  private async withMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationTail
    let release!: () => void
    this.mutationTail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  // ── buckets ─────────────────────────────────────────────────────────────

  /**
   * Prometheus text exposition for the storage metadata that Lite owns. Bucket
   * and object counts are service-role only because they can reveal tenant
   * activity even when object bytes themselves remain private.
   */
  private async metrics(ctx: RequestContext): Promise<Response> {
    const denied = this.requireService(ctx)
    if (denied) return denied
    const [buckets, objects] = await Promise.all([
      this.db.query<{ count: number }>(`select count(*)::int as count from storage.buckets`),
      this.db.query<{ count: number; bytes: string | number | null }>(
        `select count(*)::int as count,
                coalesce(sum(case when metadata->>'size' ~ '^[0-9]+$' then (metadata->>'size')::bigint else 0 end), 0) as bytes
         from storage.objects`
      ),
    ])
    const bucketCount = buckets.rows[0]?.count ?? 0
    const objectCount = objects.rows[0]?.count ?? 0
    const objectBytes = Number(objects.rows[0]?.bytes ?? 0)
    const body = [
      '# HELP storage_buckets_total Number of storage buckets.',
      '# TYPE storage_buckets_total gauge',
      `storage_buckets_total ${bucketCount}`,
      '# HELP storage_objects_total Number of storage object metadata rows.',
      '# TYPE storage_objects_total gauge',
      `storage_objects_total ${objectCount}`,
      '# HELP storage_object_bytes_total Sum of declared object sizes in bytes.',
      '# TYPE storage_object_bytes_total gauge',
      `storage_object_bytes_total ${Number.isFinite(objectBytes) ? objectBytes : 0}`,
      '',
    ].join('\n')
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' },
    })
  }

  private requireService(ctx: RequestContext): Response | null {
    if (ctx.role !== 'service_role') {
      return storageError(403, 'Unauthorized', 'Bucket management requires the service_role key')
    }
    return null
  }

  private async createBucket(req: Request, ctx: RequestContext): Promise<Response> {
    const denied = this.requireService(ctx)
    if (denied) return denied
    const body = (await req.json().catch(() => ({}))) as {
      id?: string
      name?: string
      public?: boolean
      file_size_limit?: number | string | null
      allowed_mime_types?: string[] | null
    }
    const id = body.id ?? body.name
    if (!id) return storageError(400, 'invalid_request', 'bucket id is required')
    if (isInternalStorageBucket(id)) {
      return storageError(400, 'invalid_request', `bucket id ${INTERNAL_STORAGE_BUCKET} is reserved`)
    }
    const existing = await this.db.query(`select id from storage.buckets where id = $1`, [id])
    if (existing.rows.length > 0) {
      return storageError(409, 'Duplicate', 'The resource already exists')
    }
    await this.db.query(
      `insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
       values ($1, $2, $3, $4, $5)`,
      [id, body.name ?? id, body.public ?? false, parseSizeLimit(body.file_size_limit), body.allowed_mime_types ?? null]
    )
    return json(200, { name: id })
  }

  private async listBuckets(): Promise<Response> {
    const res = await this.db.query(`select * from storage.buckets order by created_at`)
    return json(200, (res.rows as BucketRow[]).map(bucketJson))
  }

  private async getBucket(id: string): Promise<Response> {
    const res = await this.db.query(`select * from storage.buckets where id = $1`, [id])
    if (res.rows.length === 0) return storageError(404, 'Bucket not found', 'Bucket not found')
    return json(200, bucketJson(res.rows[0] as BucketRow))
  }

  private async updateBucket(req: Request, ctx: RequestContext, id: string): Promise<Response> {
    const denied = this.requireService(ctx)
    if (denied) return denied
    const body = (await req.json().catch(() => ({}))) as {
      public?: boolean
      file_size_limit?: number | string | null
      allowed_mime_types?: string[] | null
    }
    const res = await this.db.query(
      `update storage.buckets
       set public = coalesce($2, public),
           file_size_limit = $3,
           allowed_mime_types = $4,
           updated_at = now()
       where id = $1 returning id`,
      [id, body.public ?? null, parseSizeLimit(body.file_size_limit), body.allowed_mime_types ?? null]
    )
    if (res.rows.length === 0) return storageError(404, 'Bucket not found', 'Bucket not found')
    return json(200, { message: 'Successfully updated' })
  }

  private async deleteBucket(ctx: RequestContext, id: string): Promise<Response> {
    const denied = this.requireService(ctx)
    if (denied) return denied
    const objects = await this.db.query(`select count(*)::int as count from storage.objects where bucket_id = $1`, [id])
    if ((objects.rows[0] as { count: number }).count > 0) {
      return storageError(409, 'Conflict', 'The bucket you tried to delete is not empty')
    }
    const res = await this.db.query(`delete from storage.buckets where id = $1 returning id`, [id])
    if (res.rows.length === 0) return storageError(404, 'Bucket not found', 'Bucket not found')
    return json(200, { message: 'Successfully deleted' })
  }

  private async emptyBucket(ctx: RequestContext, id: string): Promise<Response> {
    const denied = this.requireService(ctx)
    if (denied) return denied
    const removed = await this.db.query<ObjectRow>(`delete from storage.objects where bucket_id = $1 returning *`, [id])
    await this.cleanupObjectRows(removed.rows)
    return json(200, { message: 'Successfully emptied' })
  }

  // ── objects ─────────────────────────────────────────────────────────────

  private async loadBucket(id: string): Promise<BucketRow | null> {
    const res = await this.db.query(`select * from storage.buckets where id = $1`, [id])
    return (res.rows[0] as BucketRow) ?? null
  }

  private async upload(req: Request, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const keyErr = invalidObjectKey(key)
    if (keyErr) return storageError(400, 'invalid_key', keyErr)
    const bucket = await this.loadBucket(bucketId)
    if (!bucket) return storageError(404, 'Bucket not found', 'Bucket not found')

    const upsert = (req.headers.get('x-upsert') ?? 'false').toLowerCase() === 'true' || req.method === 'PUT'
    let contentType = req.headers.get('content-type') ?? 'application/octet-stream'
    let contentEncoding = req.headers.get('content-encoding') ?? undefined
    let cacheControl = req.headers.get('cache-control') ?? 'no-cache'
    let bytes: Uint8Array
    const sizeLimit = this.effectiveFileSizeLimit(bucket)

    if (contentType.startsWith('multipart/form-data')) {
      // storage-js wraps Blob/File bodies in FormData with an EMPTY field
      // name, which some runtimes' formData() drops - parse bytes ourselves.
      const boundary = contentType.match(/boundary="?([^";]+)"?/)?.[1]
      if (!boundary) return storageError(400, 'invalid_request', 'multipart body without boundary')
      const multipartLimit = Math.min(Number.MAX_SAFE_INTEGER, sizeLimit + MULTIPART_OVERHEAD_LIMIT)
      const multipartBody = await readLimitedBody(req, multipartLimit)
      if (multipartBody === null) {
        return storageError(413, 'Payload too large', 'The object exceeded the maximum allowed size')
      }
      const parts = parseMultipart(multipartBody, boundary)
      const filePart = parts.find((p) => p.filename !== undefined || p.contentType !== undefined)
      if (!filePart) return storageError(400, 'invalid_request', 'no file found in multipart body')
      const cc = parts.find((p) => p.name === 'cacheControl')
      if (cc) cacheControl = new TextDecoder().decode(cc.data)
      const encoding = parts.find((p) => p.name === 'contentEncoding')
      if (encoding) contentEncoding = new TextDecoder().decode(encoding.data)
      bytes = filePart.data
      contentType = filePart.contentType ?? 'application/octet-stream'
    } else {
      const body = await readLimitedBody(req, sizeLimit)
      if (body === null) {
        return storageError(413, 'Payload too large', 'The object exceeded the maximum allowed size')
      }
      bytes = body
    }

    // Per-bucket limit, falling back to the project-wide default (config.toml
    // storage.file_size_limit) when the bucket sets none.
    if (bytes.length > sizeLimit) {
      return storageError(413, 'Payload too large', 'The object exceeded the maximum allowed size')
    }
    const mimeError = invalidMimeType(bucket, contentType)
    if (mimeError) return mimeError

    try {
      const id = await this.persistObject(ctx, bucketId, key, bytes, contentType, cacheControl, upsert, contentEncoding)
      return json(200, { Key: `${bucketId}/${key}`, Id: id })
    } catch (e) {
      if (e instanceof RlsPolicyError) return rlsDeniedResponse()
      const pg = e as { code?: string }
      if (pg.code === '23505') {
        return storageError(409, 'Duplicate', 'The resource already exists')
      }
      throw e
    }
  }

  private async transformImageResponse(row: ObjectRow, url: URL, head: boolean): Promise<Response> {
    const parsed = parseImageTransform(url.searchParams)
    if (!parsed.ok) return storageError(parsed.status, parsed.error, parsed.message)
    const declaredSize = objectSize(row)
    if (declaredSize !== undefined && declaredSize > this.transformLimits.maxInputBytes) {
      const rejected = imageTransformInputTooLarge(this.transformLimits.maxInputBytes)
      return storageError(rejected.status, rejected.error, rejected.message)
    }

    let result: ImageTransformResult
    try {
      result = await this.imageTransforms.getOrTransform(imageTransformCacheKey(row.version, parsed.value), async () => {
        const source = await this.readObjectSource(row)
        if (source === null) throw new StorageObjectMissingError()
        return transformImage(source, parsed.value, objectSize(row), this.transformLimits)
      })
    } catch (error) {
      if (error instanceof StorageObjectMissingError) {
        return storageError(404, 'not_found', 'Object not found')
      }
      throw error
    }
    if (!result.ok) return storageError(result.status, result.error, result.message)

    const headers = objectHeaders(row, result.bytes.length)
    headers.delete('content-disposition')
    headers.delete('etag')
    headers.set('content-type', result.contentType)
    return new Response(head ? null : (result.bytes as BodyInit), { status: 200, headers })
  }

  private async resolveRenderObject(
    ctx: RequestContext,
    url: URL,
    kind: string,
    bucket: string,
    key: string,
    method: string,
  ): Promise<ObjectRow | Response | null> {
    if (kind === 'public' && (method === 'GET' || method === 'HEAD')) {
      return await this.loadPublicObject(bucket, key)
    }
    if (kind === 'authenticated' && (method === 'GET' || method === 'HEAD')) {
      return await this.loadAuthenticatedObject(ctx, bucket, key)
    }
    if (kind === 'sign' && method === 'GET') {
      return await this.loadSignedObject(url, bucket, key)
    }
    return null
  }

  private async renderPdfMetaResponse(row: ObjectRow, head: boolean): Promise<Response> {
    if (!looksLikePdfObject(row)) {
      return storageError(400, 'InvalidRequest', 'Source object is not a PDF document')
    }
    const bytes = await this.readObjectBytes(row)
    if (!bytes) return storageError(404, 'not_found', 'Object not found')
    const inspected = await inspectPdfLocal(bytes)
    if (!inspected.ok) return storageError(inspected.status, inspected.error, inspected.message)

    const payload = JSON.stringify({ pages: inspected.pages, format: 'pdf', mime_type: 'application/pdf' })
    const headers = objectHeaders(row, payload.length)
    headers.delete('content-disposition')
    headers.delete('etag')
    headers.set('content-type', 'application/json')
    headers.set('x-pdf-page-count', String(inspected.pages))
    return new Response(head ? null : payload, { status: 200, headers })
  }

  private async renderPdfPageResponse(row: ObjectRow, url: URL, head: boolean): Promise<Response> {
    if (!looksLikePdfObject(row)) {
      return storageError(400, 'InvalidRequest', 'Source object is not a PDF document')
    }
    const pageRaw = url.searchParams.get('page')
    const page = pageRaw === null ? 1 : Number(pageRaw)
    if (!Number.isInteger(page) || page < 1 || page > 10000) {
      return storageError(400, 'InvalidRequest', 'page must be a positive integer')
    }
    const dpiRaw = url.searchParams.get('dpi') ?? url.searchParams.get('pdf_dpi')
    const dpi = dpiRaw === null ? 150 : Number(dpiRaw)
    if (!Number.isInteger(dpi) || dpi < 36 || dpi > 600) {
      return storageError(400, 'InvalidRequest', 'dpi must be an integer between 36 and 600')
    }

    const effectiveQuery = new URLSearchParams(url.searchParams)
    if (!effectiveQuery.has('format')) {
      effectiveQuery.set('format', 'webp')
    }
    const parsed = parseImageTransform(effectiveQuery)
    if (!parsed.ok) return storageError(parsed.status, parsed.error, parsed.message)

    const bytes = await this.readObjectBytes(row)
    if (!bytes) return storageError(404, 'not_found', 'Object not found')

    const rendered = await renderPdfPageLocal(bytes, page, dpi)
    if (!rendered.ok) return storageError(rendered.status, rendered.error, rendered.message)

    const transformed = await transformImage(rendered.pngBytes, parsed.value, rendered.pngBytes.byteLength, this.transformLimits)
    if (!transformed.ok) return storageError(transformed.status, transformed.error, transformed.message)

    const headers = objectHeaders(row, transformed.bytes.length)
    headers.delete('content-disposition')
    headers.delete('etag')
    headers.set('content-type', transformed.contentType)
    headers.set('x-pdf-page-count', String(rendered.totalPages))
    return new Response(head ? null : (transformed.bytes as BodyInit), { status: 200, headers })
  }

  private async renderVideoMetaResponse(row: ObjectRow, head: boolean): Promise<Response> {
    if (!looksLikeVideoObject(row)) {
      return storageError(400, 'InvalidRequest', 'Source object is not a video file')
    }
    const bytes = await this.readObjectBytes(row)
    if (!bytes) return storageError(404, 'not_found', 'Object not found')
    const inspected = await inspectVideoLocal(bytes)
    if (!inspected.ok) return storageError(inspected.status, inspected.error, inspected.message)

    const payload = JSON.stringify(inspected.meta)
    const headers = objectHeaders(row, payload.length)
    headers.delete('content-disposition')
    headers.delete('etag')
    headers.set('content-type', 'application/json')
    headers.set('x-video-width', String(inspected.meta.width))
    headers.set('x-video-height', String(inspected.meta.height))
    headers.set('x-video-duration', String(inspected.meta.duration))
    return new Response(head ? null : payload, { status: 200, headers })
  }

  private async renderVideoFrameResponse(row: ObjectRow, url: URL, head: boolean): Promise<Response> {
    if (!looksLikeVideoObject(row)) {
      return storageError(400, 'InvalidRequest', 'Source object is not a video file')
    }
    const secondRaw = url.searchParams.get('second') ?? url.searchParams.get('vts') ?? url.searchParams.get('video_thumbnail_second')
    const second = secondRaw === null ? 0 : Number(secondRaw)
    if (!Number.isFinite(second) || second < 0) {
      return storageError(400, 'InvalidRequest', 'second must be a non-negative number')
    }

    const effectiveQuery = new URLSearchParams(url.searchParams)
    if (!effectiveQuery.has('format')) {
      effectiveQuery.set('format', 'webp')
    }
    const parsed = parseImageTransform(effectiveQuery)
    if (!parsed.ok) return storageError(parsed.status, parsed.error, parsed.message)

    const bytes = await this.readObjectBytes(row)
    if (!bytes) return storageError(404, 'not_found', 'Object not found')

    const extracted = await extractVideoFrameLocal(bytes, second)
    if (!extracted.ok) return storageError(extracted.status, extracted.error, extracted.message)

    const transformed = await transformImage(extracted.pngBytes, parsed.value, extracted.pngBytes.byteLength, this.transformLimits)
    if (!transformed.ok) return storageError(transformed.status, transformed.error, transformed.message)

    const headers = objectHeaders(row, transformed.bytes.length)
    headers.delete('content-disposition')
    headers.delete('etag')
    headers.set('content-type', transformed.contentType)
    if (extracted.meta) {
      headers.set('x-video-width', String(extracted.meta.width))
      headers.set('x-video-height', String(extracted.meta.height))
      headers.set('x-video-duration', String(extracted.meta.duration))
    }
    return new Response(head ? null : (transformed.bytes as BodyInit), { status: 200, headers })
  }

  /** Write immutable bytes first, then atomically switch the metadata pointer. */
  private async persistObject(
    ctx: RequestContext,
    bucketId: string,
    key: string,
    bytes: Uint8Array,
    contentType: string,
    cacheControl: string,
    upsert: boolean,
    contentEncoding?: string
  ): Promise<string> {
    const metadata = objectMetadata(bytes.length, contentType, cacheControl, contentEncoding)
    const ownership = storageObjectOwnership(ctx)
    const previous = (
      await this.db.query<ObjectRow>(`select * from storage.objects where bucket_id = $1 and name = $2`, [bucketId, key])
    ).rows[0]
    const objectId = previous?.id ?? crypto.randomUUID()
    const version = createObjectVersion()
    const stagedKey = await this.stageObjectBytes(version, bytes)
    const conflictClause = upsert
      ? `on conflict (bucket_id, name) do update
           set metadata = excluded.metadata, owner = excluded.owner, owner_id = excluded.owner_id,
               updated_at = now(), version = excluded.version`
      : ''
    try {
      // Do not use RETURNING here. PostgreSQL evaluates RETURNING through the
      // caller's SELECT policy, which would make an otherwise valid INSERT
      // policy insufficient for an upload. The object id is already known and
      // the storage API only needs it in the response.
      await this.db.withContext(ctx, (query) =>
        query(
          `insert into storage.objects (id, bucket_id, name, owner, owner_id, metadata, version)
           values ($1, $2, $3, $4::uuid, $5, $6::jsonb, $7) ${conflictClause}`,
          [objectId, bucketId, key, ownership.legacyOwner, ownership.ownerId, JSON.stringify(metadata), version]
        )
      )
    } catch (error) {
      if (isRlsDenied(error)) {
        // Clean up the staged bytes, then surface an actionable RLS hint
        // instead of the bare Postgres "row-level security" message.
        try { await this.driver.delete(stagedKey) } catch { /* best-effort */ }
        throw new RlsPolicyError(error)
      }
      await this.discardStagedBytes(stagedKey, error)
    }
    if (previous) await this.cleanupObjectRows([previous])
    return objectId
  }

  // ── resumable (TUS) uploads ───────────────────────────────────────────────
  // A minimal TUS 1.0.0 server (creation, creation-with-upload, core PATCH,
  // termination) for supabase-js's resumable uploads. Upload state is held in
  // memory, so it resumes across network interruptions within a server session.

  private async handleTus(
    req: Request,
    ctx: RequestContext,
    url: URL,
    id: string,
    method: string
  ): Promise<Response> {
    const tus = (extra: Record<string, string> = {}): Record<string, string> => ({
      'tus-resumable': TUS_VERSION,
      ...extra,
    })
    this.pruneTusUploads()

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: tus({ 'tus-version': TUS_VERSION, 'tus-extension': 'creation,creation-with-upload,termination' }),
      })
    }
    if (req.headers.get('tus-resumable') !== TUS_VERSION) {
      return new Response(null, { status: 412, headers: tus() })
    }

    // POST /upload/resumable — create a new upload
    if (id === '' && method === 'POST') {
      const length = parseNonNegativeIntegerHeader(req.headers.get('upload-length'))
      if (length === null) {
        return storageError(400, 'invalid_request', 'a non-negative Upload-Length header is required')
      }
      const meta = parseTusMetadata(req.headers.get('upload-metadata'))
      const bucketId = meta.bucketName
      const key = meta.objectName
      if (!bucketId || !key) {
        return storageError(400, 'invalid_request', 'bucketName and objectName upload metadata are required')
      }
      const keyError = invalidObjectKey(key)
      if (keyError) return storageError(400, 'invalid_key', keyError)
      const bucket = await this.loadBucket(bucketId)
      if (!bucket) return storageError(404, 'Bucket not found', 'Bucket not found')
      if (length > this.effectiveFileSizeLimit(bucket)) {
        return storageError(413, 'Payload too large', 'The object exceeded the maximum allowed size')
      }
      const contentType = meta.contentType ?? 'application/octet-stream'
      const mimeError = invalidMimeType(bucket, contentType)
      if (mimeError) return mimeError
      const upsert = (req.headers.get('x-upsert') ?? 'false').toLowerCase() === 'true'
      if (length === 0) {
        if ((req.headers.get('content-type') ?? '').includes('application/offset+octet-stream')) {
          const body = await readLimitedBody(req, 0)
          if (body === null) return storageError(400, 'invalid_request', 'zero-length uploads cannot carry a chunk')
        }
        try {
          await this.persistObject(
            ctx,
            bucketId,
            key,
            new Uint8Array(),
            contentType,
            meta.cacheControl ?? 'no-cache',
            upsert,
            meta.contentEncoding
          )
        } catch (error) {
          if (error instanceof RlsPolicyError) return rlsDeniedResponse()
          const pg = error as { code?: string }
          if (pg.code === '23505') return storageError(409, 'Duplicate', 'The resource already exists')
          throw error
        }
        const uploadId = crypto.randomUUID()
        this.tusUploads.set(uploadId, {
          bucketId,
          key,
          contentType,
          cacheControl: meta.cacheControl ?? 'no-cache',
          upsert,
          length: 0,
          offset: 0,
          chunks: [],
          ctx,
          completedAt: Date.now(),
        })
        this.pruneTusUploads()
        return new Response(null, {
          status: 201,
          headers: tus({
            location: `${url.origin}/storage/v1/upload/resumable/${uploadId}`,
            'upload-offset': '0',
            'upload-length': '0',
          }),
        })
      }
      const activeUploads = [...this.tusUploads.values()].filter((upload) => upload.completedAt === undefined).length
      if (activeUploads >= MAX_CONCURRENT_TUS_UPLOADS) {
        return storageError(429, 'too_many_requests', 'Too many resumable uploads are active')
      }
      const preflightError = await this.preflightObjectWrite(ctx, bucketId, key, length, meta.contentType, meta.cacheControl, upsert)
      if (preflightError) return preflightError
      const uploadId = crypto.randomUUID()
      const upload: TusUpload = {
        bucketId,
        key,
        contentType,
        contentEncoding: meta.contentEncoding,
        cacheControl: meta.cacheControl ?? 'no-cache',
        upsert,
        length,
        offset: 0,
        chunks: [],
        ctx,
      }
      this.tusUploads.set(uploadId, upload)

      // creation-with-upload: an initial chunk may ride along on the POST
      if ((req.headers.get('content-type') ?? '').includes('application/offset+octet-stream')) {
        const chunk = await readLimitedBody(req, length)
        if (chunk === null) {
          this.tusUploads.delete(uploadId)
          return storageError(400, 'invalid_request', 'chunk exceeds the declared Upload-Length')
        }
        if (chunk.length > 0) {
          const err = await this.appendTus(uploadId, upload, 0, chunk)
          if (err) return err
        }
      }
      return new Response(null, {
        status: 201,
        headers: tus({
          location: `${url.origin}/storage/v1/upload/resumable/${uploadId}`,
          'upload-offset': String(upload.offset),
        }),
      })
    }

    const upload = id ? this.tusUploads.get(id) : undefined

    if (method === 'HEAD') {
      if (!upload) return new Response(null, { status: 404, headers: tus() })
      return new Response(null, {
        status: 200,
        headers: tus({
          'upload-offset': String(upload.offset),
          'upload-length': String(upload.length),
          'cache-control': 'no-store',
        }),
      })
    }

    if (method === 'PATCH') {
      if (!upload) return new Response(null, { status: 404, headers: tus() })
      if (upload.completedAt !== undefined) return new Response(null, { status: 409, headers: tus() })
      if (!(req.headers.get('content-type') ?? '').includes('application/offset+octet-stream')) {
        return new Response(null, { status: 415, headers: tus() })
      }
      const offset = parseNonNegativeIntegerHeader(req.headers.get('upload-offset'))
      if (offset === null) return storageError(400, 'invalid_request', 'Upload-Offset must be a non-negative integer')
      if (offset !== upload.offset) {
        return new Response(null, { status: 409, headers: tus() }) // offset mismatch
      }
      const chunk = await readLimitedBody(req, upload.length - upload.offset)
      if (chunk === null) {
        this.tusUploads.delete(id)
        return storageError(400, 'invalid_request', 'chunk exceeds the declared Upload-Length')
      }
      const err = await this.appendTus(id, upload, offset, chunk)
      if (err) return err
      return new Response(null, { status: 204, headers: tus({ 'upload-offset': String(upload.offset) }) })
    }

    if (method === 'DELETE') {
      this.tusUploads.delete(id)
      return new Response(null, { status: 204, headers: tus() })
    }

    return storageError(404, 'not_found', 'unknown resumable upload endpoint')
  }

  /** Append a chunk at `offset`; finalize the object once fully received. */
  private async appendTus(
    id: string,
    upload: TusUpload,
    offset: number,
    chunk: Uint8Array
  ): Promise<Response | undefined> {
    if (offset + chunk.length > upload.length) {
      this.tusUploads.delete(id)
      return storageError(400, 'invalid_request', 'chunk exceeds the declared Upload-Length')
    }
    upload.chunks.push(chunk.slice())
    upload.offset = offset + chunk.length
    if (upload.offset < upload.length) return undefined

    try {
      const data = new Uint8Array(upload.length)
      let cursor: number = 0
      for (const part of upload.chunks) {
        data.set(part, cursor)
        cursor += part.length
      }
      await this.persistObject(
        upload.ctx,
        upload.bucketId,
        upload.key,
        data,
        upload.contentType,
        upload.cacheControl,
        upload.upsert,
        upload.contentEncoding
      )
    } catch (e) {
      this.tusUploads.delete(id)
      if (e instanceof RlsPolicyError) return rlsDeniedResponse()
      const pg = e as { code?: string }
      if (pg.code === '23505') return storageError(409, 'Duplicate', 'The resource already exists')
      throw e
    }
    upload.chunks = []
    upload.completedAt = Date.now()
    this.pruneTusUploads()
    return undefined
  }

  private pruneTusUploads(): void {
    const cutoff = Date.now() - COMPLETED_TUS_RETENTION_MS
    for (const [id, upload] of this.tusUploads) {
      if (upload.completedAt !== undefined && upload.completedAt < cutoff) this.tusUploads.delete(id)
    }
    const completed = [...this.tusUploads.entries()]
      .filter((entry): entry is [string, TusUpload & { completedAt: number }] => entry[1].completedAt !== undefined)
      .sort((left, right) => left[1].completedAt - right[1].completedAt)
    for (const [id] of completed.slice(0, -MAX_COMPLETED_TUS_UPLOADS)) this.tusUploads.delete(id)
  }

  private effectiveFileSizeLimit(bucket: BucketRow): number {
    return bucket.file_size_limit != null
      ? Number(bucket.file_size_limit)
      : this.config.defaultFileSizeLimit ?? DEFAULT_FILE_SIZE_LIMIT
  }

  private async preflightObjectWrite(
    ctx: RequestContext,
    bucketId: string,
    key: string,
    size: number,
    contentType: string | undefined,
    cacheControl: string | undefined,
    upsert: boolean
  ): Promise<Response | null> {
    const ownership = storageObjectOwnership(ctx)
    const conflictClause = upsert
      ? `on conflict (bucket_id, name) do update
           set metadata = excluded.metadata, owner = excluded.owner, owner_id = excluded.owner_id,
               updated_at = now(), version = excluded.version`
      : ''
    try {
      await this.db.withContext(ctx, async (query) => {
        await query(
          `insert into storage.objects (bucket_id, name, owner, owner_id, metadata, version)
           values ($1, $2, $3::uuid, $4, $5::jsonb, $6) ${conflictClause}`,
          [
            bucketId,
            key,
            ownership.legacyOwner,
            ownership.ownerId,
            JSON.stringify(objectMetadata(size, contentType ?? 'application/octet-stream', cacheControl ?? 'no-cache')),
            createObjectVersion(),
          ]
        )
        throw PREFLIGHT_ROLLBACK
      })
    } catch (error) {
      if (error === PREFLIGHT_ROLLBACK) return null
      const pg = error as { code?: string }
      if (pg.code === '23505') return storageError(409, 'Duplicate', 'The resource already exists')
      if (
        pg.code === '42501' ||
        (error instanceof Error && /row-level security|permission denied/i.test(error.message))
      ) {
        return rlsDeniedResponse()
      }
      throw error
    }
    return null
  }

  private async download(ctx: RequestContext, bucketId: string, key: string, head: boolean): Promise<Response> {
    const row = await this.loadAuthenticatedObject(ctx, bucketId, key)
    if (row instanceof Response) return row
    return this.serveObject(row, head)
  }

  private async loadAuthenticatedObject(
    ctx: RequestContext,
    bucketId: string,
    key: string
  ): Promise<ObjectRow | Response> {
    const res = await this.db.withContext(ctx, (q) =>
      q(`select * from storage.objects where bucket_id = $1 and name = $2`, [bucketId, key])
    )
    const row = res.rows[0] as ObjectRow | undefined
    if (!row) return storageError(404, 'not_found', 'Object not found')
    return row
  }

  private async downloadPublic(bucketId: string, key: string, head: boolean): Promise<Response> {
    const row = await this.loadPublicObject(bucketId, key)
    if (row instanceof Response) return row
    return this.serveObject(row, head)
  }

  private async loadPublicObject(bucketId: string, key: string): Promise<ObjectRow | Response> {
    const bucket = await this.loadBucket(bucketId)
    if (!bucket?.public) return storageError(400, 'not_found', 'Bucket is not public')
    const res = await this.db.query(`select * from storage.objects where bucket_id = $1 and name = $2`, [
      bucketId,
      key,
    ])
    const row = res.rows[0] as ObjectRow | undefined
    if (!row) return storageError(404, 'not_found', 'Object not found')
    return row
  }

  private async serveObject(row: ObjectRow, head: boolean): Promise<Response> {
    const bytes = await this.readObjectBytes(row)
    if (bytes === null) return storageError(404, 'not_found', 'Object not found')
    const contentType = String(row.metadata?.mimetype ?? 'application/octet-stream')
    const headers = objectHeaders(row, bytes.length)
    // The content-type is attacker-controlled at upload time; force active
    // content to download instead of rendering same-origin (stored-XSS guard).
    if (isRenderableActiveType(contentType)) headers.set('content-disposition', 'attachment')
    return new Response(head ? null : (bytes as BodyInit), { status: 200, headers })
  }

  private async removeObjects(req: Request, ctx: RequestContext, bucketId: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as { prefixes?: string[] }
    const prefixes = body.prefixes ?? []
    if (prefixes.length === 0) return json(200, [])
    const removed = await this.db.withContext(ctx, (query) =>
      query(`delete from storage.objects where bucket_id = $1 and name = any($2::text[]) returning *`, [
          bucketId,
          `{${prefixes.map((p) => `"${p.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`).join(',')}}`,
      ])
    )
    const removedRows = removed.rows as ObjectRow[]
    await this.cleanupObjectRows(removedRows)
    return json(200, removedRows.map((row) => objectJson(row)))
  }

  private async removeOne(ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const removed = await this.db.withContext(ctx, (query) =>
      query(`delete from storage.objects where bucket_id = $1 and name = $2 returning *`, [bucketId, key])
    )
    const row = removed.rows[0] as ObjectRow | undefined
    if (!row) return storageError(404, 'not_found', 'Object not found')
    await this.cleanupObjectRows([row])
    return json(200, { message: 'Successfully deleted' })
  }

  private async moveOrCopy(req: Request, ctx: RequestContext, mode: 'move' | 'copy'): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as {
      bucketId?: string
      sourceKey?: string
      destinationKey?: string
      destinationBucket?: string
    }
    if (!body.bucketId || !body.sourceKey || !body.destinationKey) {
      return storageError(400, 'invalid_request', 'bucketId, sourceKey and destinationKey are required')
    }
    const srcErr = invalidObjectKey(body.sourceKey)
    if (srcErr) return storageError(400, 'invalid_key', srcErr)
    const dstErr = invalidObjectKey(body.destinationKey)
    if (dstErr) return storageError(400, 'invalid_key', dstErr)
    const dstBucket = body.destinationBucket ?? body.bucketId
    if (dstBucket === body.bucketId && body.destinationKey === body.sourceKey) {
      return storageError(400, 'invalid_request', 'source and destination must be different')
    }
    const source = await this.db.withContext(ctx, (query) =>
      query(`select * from storage.objects where bucket_id = $1 and name = $2`, [body.bucketId, body.sourceKey])
    )
    if (source.rows.length === 0) return storageError(404, 'not_found', 'Object not found')
    const sourceRow = source.rows[0] as ObjectRow
    const bytes = await this.readObjectBytes(sourceRow)
    if (bytes === null) return storageError(404, 'not_found', 'Object not found')
    const destinationBucket = await this.loadBucket(dstBucket)
    if (!destinationBucket) return storageError(404, 'Bucket not found', 'Bucket not found')
    if (bytes.length > this.effectiveFileSizeLimit(destinationBucket)) {
      return storageError(413, 'Payload too large', 'The object exceeded the maximum allowed size')
    }
    const contentType = String(sourceRow.metadata?.mimetype ?? 'application/octet-stream')
    const mimeError = invalidMimeType(destinationBucket, contentType)
    if (mimeError) return mimeError
    const version = createObjectVersion()
    const stagedKey = await this.stageObjectBytes(version, bytes)

    if (mode === 'move') {
      try {
        const moved = await this.db.withContext(ctx, (query) =>
          query(
            `update storage.objects set bucket_id = $3, name = $4, version = $5, updated_at = now()
             where bucket_id = $1 and name = $2 returning id`,
            [body.bucketId, body.sourceKey, dstBucket, body.destinationKey, version]
          )
        )
        if (moved.rows.length === 0) throw new Error('storage move source disappeared')
      } catch (error) {
        await this.discardStagedBytes(stagedKey, error)
      }
      await this.cleanupObjectRows([sourceRow])
      return json(200, { message: 'Successfully moved' })
    }

    const copyId = crypto.randomUUID()
    const ownership = storageObjectOwnership(ctx)
    try {
      const copied = await this.db.withContext(ctx, (query) =>
        query(
          `insert into storage.objects (id, bucket_id, name, owner, owner_id, metadata, version)
           select $1, $4, $5, $6::uuid, $7, metadata, $8
           from storage.objects where bucket_id = $2 and name = $3
           returning *`,
          [
            copyId,
            body.bucketId,
            body.sourceKey,
            dstBucket,
            body.destinationKey,
            ownership.legacyOwner,
            ownership.ownerId,
            version,
          ]
        )
      )
      if (copied.rows.length === 0) throw new Error('storage copy source disappeared')
    } catch (error) {
      return this.discardStagedBytes(stagedKey, error)
    }
    return json(200, { Id: copyId, Key: `${dstBucket}/${body.destinationKey}` })
  }

  private async stageObjectBytes(version: string, bytes: Uint8Array): Promise<string> {
    const stagedKey = objectVersionKey(version)
    try {
      await this.driver.put(stagedKey, bytes)
      return stagedKey
    } catch (error) {
      return this.discardStagedBytes(stagedKey, error)
    }
  }

  private async discardStagedBytes(stagedKey: string, error: unknown): Promise<never> {
    try {
      await this.driver.delete(stagedKey)
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'storage mutation failed and staged-byte cleanup did not complete')
    }
    throw error
  }

  private async readObjectBytes(row: ObjectRow): Promise<Uint8Array | null> {
    return this.driver.get(storageKey(row))
  }

  private async readObjectSource(row: ObjectRow): Promise<Uint8Array | Blob | null> {
    const key = storageKey(row)
    return this.driver.getBlob ? this.driver.getBlob(key) : this.driver.get(key)
  }

  private async cleanupObjectRows(rows: ObjectRow[]): Promise<void> {
    const keys = rows.flatMap((row) => [
      ...(isVersionedObjectVersion(row.version) ? [objectVersionKey(row.version)] : []),
      legacyObjectKey(row),
    ])
    if (keys.length === 0) return
    try {
      await this.driver.deleteMany([...new Set(keys)])
    } catch (error) {
      this.config.log?.(`[storage] unreferenced object cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
      if (this.driver.cleanupFailureMode === 'propagate') throw error
    }
  }

  private async listObjects(req: Request, ctx: RequestContext, bucketId: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as {
      prefix?: string
      limit?: number
      offset?: number
      search?: string
      sortBy?: { column?: string; order?: string }
    }
    let prefix = body.prefix ?? ''
    if (prefix !== '' && !prefix.endsWith('/')) prefix += '/'

    const res = await this.db.withContext(ctx, (q) =>
      q(`select * from storage.objects where bucket_id = $1 and name like $2 order by name`, [
        bucketId,
        `${likeEscape(prefix)}%`,
      ])
    )

    const files: Record<string, ObjectRow> = {}
    const folders = new Set<string>()
    for (const row of res.rows as ObjectRow[]) {
      const relative = row.name.slice(prefix.length)
      const slash = relative.indexOf('/')
      if (slash === -1) files[relative] = row
      else folders.add(relative.slice(0, slash))
    }

    let entries: { name: string; row: ObjectRow | null }[] = [
      ...[...folders].map((name) => ({ name, row: null })),
      ...Object.entries(files).map(([name, row]) => ({ name, row })),
    ]
    const search = body.search
    if (search) entries = entries.filter((e) => e.name.includes(search))

    const column = body.sortBy?.column ?? 'name'
    const asc = (body.sortBy?.order ?? 'asc') === 'asc'
    entries.sort((a, b) => {
      const av = column === 'name' ? a.name : String((a.row as unknown as Record<string, unknown>)?.[column] ?? '')
      const bv = column === 'name' ? b.name : String((b.row as unknown as Record<string, unknown>)?.[column] ?? '')
      return asc ? av.localeCompare(bv) : bv.localeCompare(av)
    })

    const offset = body.offset ?? 0
    const limit = body.limit ?? 100
    const page = entries.slice(offset, offset + limit)
    return json(
      200,
      page.map((e) =>
        e.row
          ? { ...objectJson(e.row), name: e.name }
          : { name: e.name, id: null, updated_at: null, created_at: null, last_accessed_at: null, metadata: null }
      )
    )
  }

  private async objectInfo(ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const res = await this.db.withContext(ctx, (q) =>
      q(`select * from storage.objects where bucket_id = $1 and name = $2`, [bucketId, key])
    )
    const row = res.rows[0] as ObjectRow | undefined
    if (!row) return storageError(404, 'not_found', 'Object not found')
    const meta = row.metadata ?? {}
    return json(200, {
      id: row.id,
      name: row.name,
      bucket_id: row.bucket_id,
      size: meta.size ?? null,
      content_type: meta.mimetype ?? null,
      cache_control: meta.cacheControl ?? null,
      etag: meta.eTag ?? null,
      metadata: meta,
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
      last_modified: meta.lastModified ?? null,
      version: row.version,
    })
  }

  // ── signed URLs ─────────────────────────────────────────────────────────

  private async signUrl(req: Request, ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as {
      expiresIn?: number
      transform?: ImageTransformRequestOptions
    }
    // visibility check under the caller's role
    const res = await this.db.withContext(ctx, (q) =>
      q(`select id from storage.objects where bucket_id = $1 and name = $2`, [bucketId, key])
    )
    if (res.rows.length === 0) return storageError(404, 'not_found', 'Object not found')
    const token = await this.makeSignToken('download', bucketId, key, body.expiresIn ?? 3600)
    const transformQuery = imageTransformToSearchParams(body.transform)
    const renderPath = transformQuery.size > 0 ? 'render/image/sign' : 'object/sign'
    transformQuery.set('token', token)
    return json(200, {
      signedURL: `/${renderPath}/${bucketId}/${encPath(key)}?${transformQuery.toString()}`,
    })
  }

  private async signUrls(req: Request, ctx: RequestContext, bucketId: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as { expiresIn?: number; paths?: string[] }
    const out: unknown[] = []
    for (const path of body.paths ?? []) {
      const res = await this.db.withContext(ctx, (q) =>
        q(`select id from storage.objects where bucket_id = $1 and name = $2`, [bucketId, path])
      )
      if (res.rows.length === 0) {
        out.push({ path, error: 'Object not found', signedURL: null })
      } else {
        const token = await this.makeSignToken('download', bucketId, path, body.expiresIn ?? 3600)
        out.push({ path, error: null, signedURL: `/object/sign/${bucketId}/${encPath(path)}?token=${token}` })
      }
    }
    return json(200, out)
  }

  private async redeemSignedUrl(url: URL, bucketId: string, key: string): Promise<Response> {
    const row = await this.loadSignedObject(url, bucketId, key)
    if (row instanceof Response) return row
    return this.serveObject(row, false)
  }

  private async loadSignedObject(url: URL, bucketId: string, key: string): Promise<ObjectRow | Response> {
    const token = url.searchParams.get('token') ?? ''
    const claims = await verifyJwt(token, this.config.jwtSecret)
    if (!claims || claims.url !== `${bucketId}/${key}` || claims.type !== 'download') {
      return storageError(400, 'InvalidJWT', 'The provided token is invalid or expired')
    }
    const res = await this.db.query(`select * from storage.objects where bucket_id = $1 and name = $2`, [
      bucketId,
      key,
    ])
    const row = res.rows[0] as ObjectRow | undefined
    if (!row) return storageError(404, 'not_found', 'Object not found')
    return row
  }

  private async signUploadUrl(ctx: RequestContext, bucketId: string, key: string): Promise<Response> {
    const keyErr = invalidObjectKey(key)
    if (keyErr) return storageError(400, 'invalid_key', keyErr)
    const bucket = await this.loadBucket(bucketId)
    if (!bucket) return storageError(404, 'Bucket not found', 'Bucket not found')
    const owner = typeof ctx.claims?.sub === 'string' ? ctx.claims.sub : undefined
    const token = await this.makeSignToken('upload', bucketId, key, 7200, owner)
    return json(200, {
      url: `/object/upload/sign/${bucketId}/${encPath(key)}?token=${token}`,
      token,
    })
  }

  private async redeemSignedUpload(req: Request, url: URL, bucketId: string, key: string): Promise<Response> {
    const token = url.searchParams.get('token') ?? ''
    const claims = await verifyJwt(token, this.config.jwtSecret)
    if (!claims || claims.url !== `${bucketId}/${key}` || claims.type !== 'upload') {
      return storageError(400, 'InvalidJWT', 'The provided token is invalid or expired')
    }
    // redeem as the token's owner (authenticated user) so RLS still governs the
    // write, rather than the RLS-bypassing service role.
    const owner = typeof claims.owner === 'string' ? claims.owner : undefined
    const uploadCtx: RequestContext = owner
      ? { role: 'authenticated', claims: { role: 'authenticated', sub: owner } }
      : { role: 'anon', claims: { role: 'anon' } }
    return this.upload(req, uploadCtx, bucketId, key)
  }

  private makeSignToken(
    type: 'download' | 'upload',
    bucketId: string,
    key: string,
    expiresIn: number,
    owner?: string
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000)
    return signJwt({ type, url: `${bucketId}/${key}`, iat: now, exp: now + clampExpiry(expiresIn), owner }, this.config.jwtSecret)
  }
}

function bucketJson(b: BucketRow): Record<string, unknown> {
  return {
    id: b.id,
    name: b.name,
    owner: '',
    public: b.public,
    file_size_limit: b.file_size_limit === null ? null : Number(b.file_size_limit),
    allowed_mime_types: b.allowed_mime_types,
    created_at: iso(b.created_at),
    updated_at: iso(b.updated_at),
  }
}

function objectJson(r: ObjectRow): Record<string, unknown> {
  return {
    name: r.name,
    bucket_id: r.bucket_id,
    owner: r.owner ?? '',
    id: r.id,
    updated_at: iso(r.updated_at),
    created_at: iso(r.created_at),
    last_accessed_at: iso(r.last_accessed_at),
    metadata: r.metadata ?? {},
  }
}

class StorageValidationError extends Error {}
class StorageObjectMissingError extends Error {}

function parseSizeLimit(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0 || v > Number.MAX_SAFE_INTEGER) {
      throw new StorageValidationError(`invalid file_size_limit: ${v}`)
    }
    return Math.floor(v)
  }
  const m = v.trim().match(/^(\d+(?:\.\d+)?)\s*(b|bytes?|kb|kib|mb|mib|gb|gib|tb|tib)?$/i)
  // a provided-but-unparseable limit must be rejected, not silently treated as
  // unlimited (which would disable the cap on a typo like "10 megabytes")
  if (!m) throw new StorageValidationError(`invalid file_size_limit: ${v}`)
  const mult: Record<string, number> = {
    b: 1,
    byte: 1,
    bytes: 1,
    kb: 1024,
    kib: 1024,
    mb: 1024 ** 2,
    mib: 1024 ** 2,
    gb: 1024 ** 3,
    gib: 1024 ** 3,
    tb: 1024 ** 4,
    tib: 1024 ** 4,
  }
  const factor = mult[(m[2] ?? 'b').toLowerCase()]
  if (factor === undefined) throw new StorageValidationError(`invalid file_size_limit: ${v}`)
  const bytes = Math.floor(parseFloat(m[1]) * factor)
  if (!Number.isFinite(bytes) || bytes <= 0 || bytes > Number.MAX_SAFE_INTEGER) {
    throw new StorageValidationError(`invalid file_size_limit: ${v}`)
  }
  return bytes
}

function objectMetadata(size: number, contentType: string, cacheControl: string, contentEncoding?: string): Record<string, unknown> {
  return {
    eTag: `"${crypto.randomUUID()}"`,
    size,
    mimetype: contentType,
    cacheControl,
    ...(contentEncoding ? { contentEncoding } : {}),
    lastModified: new Date().toISOString(),
    contentLength: size,
    httpStatusCode: 200,
  }
}

function objectHeaders(row: ObjectRow, contentLength: number): Headers {
  const metadata = row.metadata ?? {}
  return new Headers({
    'content-type': String(metadata.mimetype ?? 'application/octet-stream'),
    ...(typeof metadata.contentEncoding === 'string' ? { 'content-encoding': metadata.contentEncoding } : {}),
    'content-length': String(contentLength),
    'cache-control': String(metadata.cacheControl ?? 'no-cache'),
    etag: String(metadata.eTag ?? '""'),
    'last-modified': new Date(String(metadata.lastModified ?? Date.now())).toUTCString(),
    'x-content-type-options': 'nosniff',
  })
}

function objectSize(row: ObjectRow): number | undefined {
  const size = Number(row.metadata?.size)
  return Number.isFinite(size) && size >= 0 ? size : undefined
}

function objectVersionKey(version: string): string {
  return `.supacloud-lite/objects/${version}`
}

function storageKey(row: ObjectRow): string {
  return isVersionedObjectVersion(row.version) ? objectVersionKey(row.version) : legacyObjectKey(row)
}

function createObjectVersion(): string {
  return `${OBJECT_VERSION_PREFIX}${crypto.randomUUID()}`
}

function isVersionedObjectVersion(version: string | null): version is string {
  return version?.startsWith(OBJECT_VERSION_PREFIX) ?? false
}

function isInternalStorageBucket(bucketId: string): boolean {
  return bucketId === INTERNAL_STORAGE_BUCKET || bucketId.startsWith(`${INTERNAL_STORAGE_BUCKET}/`)
}

function legacyObjectKey(row: ObjectRow): string {
  return `${row.bucket_id}/${row.name}`
}

export function invalidMimeType(bucket: Pick<BucketRow, 'allowed_mime_types'>, contentType: string): Response | null {
  if (!bucket.allowed_mime_types?.length) return null
  const base = contentType.split(';')[0].trim().toLowerCase()
  const allowed = bucket.allowed_mime_types.some(
    (mimeType) => {
      const normalized = mimeType.trim().toLowerCase()
      return normalized === base || (normalized.endsWith('/*') && base.startsWith(normalized.slice(0, -1)))
    }
  )
  return allowed ? null : storageError(415, 'invalid_mime_type', `mime type ${base} is not supported`)
}

function parseNonNegativeIntegerHeader(value: string | null): number | null {
  if (value === null || !/^(0|[1-9]\d*)$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

export function cancelStorageBody(body: { cancel(): Promise<unknown> } | null): void {
  // A wrapped HTTP request may wait for its upstream before cancellation settles.
  // Cancellation is best-effort once rejected; it must not block the error response.
  void body?.cancel().catch(() => {})
}

export async function readLimitedBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    cancelStorageBody(request.body)
    return null
  }
  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    cancelStorageBody(request.body)
    return null
  }
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total: number = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (total + value.byteLength > maxBytes) {
        cancelStorageBody(reader)
        return null
      }
      chunks.push(value)
      total += value.byteLength
    }
  } catch (error) {
    cancelStorageBody(reader)
    throw error
  } finally {
    reader.releaseLock()
  }
  const body = new Uint8Array(total)
  let offset: number = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

interface MultipartPart {
  name: string
  filename?: string
  contentType?: string
  data: Uint8Array
}

/** Minimal byte-safe multipart/form-data parser (works identically on Node, Bun, browsers). */
export function parseMultipart(bytes: Uint8Array, boundary: string): MultipartPart[] {
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  const delim = enc.encode(`--${boundary}`)
  const parts: MultipartPart[] = []

  const indexOf = (needle: Uint8Array, from: number): number => {
    outer: for (let i = from; i <= bytes.length - needle.length; i++) {
      for (let j: number = 0; j < needle.length; j++) {
        if (bytes[i + j] !== needle[j]) continue outer
      }
      return i
    }
    return -1
  }

  let pos = indexOf(delim, 0)
  while (pos !== -1) {
    const headerStart = pos + delim.length + 2 // skip \r\n (or "--" at the end)
    if (bytes[pos + delim.length] === 0x2d && bytes[pos + delim.length + 1] === 0x2d) break
    const headerEnd = indexOf(enc.encode('\r\n\r\n'), headerStart)
    if (headerEnd === -1) break
    const headerText = dec.decode(bytes.subarray(headerStart, headerEnd))
    const next = indexOf(delim, headerEnd + 4)
    if (next === -1) break
    const data = bytes.subarray(headerEnd + 4, next - 2) // strip trailing \r\n

    const disposition = headerText.match(/content-disposition:[^\r\n]*/i)?.[0] ?? ''
    parts.push({
      name: disposition.match(/[^a-z]name="([^"]*)"/i)?.[1] ?? '',
      filename: disposition.match(/filename="([^"]*)"/i)?.[1],
      contentType: headerText.match(/content-type:\s*([^\r\n;]+)/i)?.[1]?.trim(),
      data: new Uint8Array(data),
    })
    pos = next
  }
  return parts
}

function likeEscape(s: string): string {
  return s.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

function encPath(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/')
}

function dec(s: string): string {
  return decodeURIComponent(s)
}

/** Parse a TUS `Upload-Metadata` header (`key <base64>,flag,...`) to a map. */
function parseTusMetadata(header: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const pair of header.split(',')) {
    const trimmed = pair.trim()
    if (trimmed === '') continue
    const sp = trimmed.indexOf(' ')
    const k = sp === -1 ? trimmed : trimmed.slice(0, sp)
    const v = sp === -1 ? '' : trimmed.slice(sp + 1)
    out[k] = v === '' ? '' : new TextDecoder().decode(Uint8Array.from(atob(v), (c) => c.charCodeAt(0)))
  }
  return out
}

const execFileAsync = promisify(execFile)

function looksLikePdfObject(row: ObjectRow): boolean {
  const mime = String(row.metadata?.mimetype ?? '').toLowerCase()
  if (mime === 'application/pdf') return true
  if (mime === 'application/octet-stream' && row.name.toLowerCase().endsWith('.pdf')) return true
  return false
}

function looksLikeVideoObject(row: ObjectRow): boolean {
  const mime = String(row.metadata?.mimetype ?? '').toLowerCase()
  if (mime.startsWith('video/')) return true
  if (mime === 'application/octet-stream' && /\.(mp4|webm|mov|mkv|avi)$/i.test(row.name)) return true
  return false
}

type LocalMediaFailure = { ok: false; status: 400 | 422; error: string; message: string }

async function withTempMediaDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'supacloud-lite-media-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function inspectPdfLocal(bytes: Uint8Array): Promise<{ ok: true; pages: number } | LocalMediaFailure> {
  return await withTempMediaDir(async (dir) => {
    const inputPath = join(dir, 'input.pdf')
    await writeFile(inputPath, bytes)
    try {
      const { stdout } = await execFileAsync('pdfinfo', [inputPath], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })
      const match = stdout.match(/^Pages:\s+(\d+)/m)
      const pages = match ? Number(match[1]) : 0
      if (!Number.isInteger(pages) || pages < 1) {
        return { ok: false, status: 422, error: 'TransformationNotSupported', message: 'Failed to determine PDF page count' }
      }
      return { ok: true, pages }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 422, error: 'TransformationNotSupported', message: `PDF inspection unavailable: ${msg}` }
    }
  })
}

async function renderPdfPageLocal(
  bytes: Uint8Array,
  page: number,
  dpi: number,
): Promise<{ ok: true; totalPages: number; pngBytes: Uint8Array } | LocalMediaFailure> {
  return await withTempMediaDir(async (dir) => {
    const inputPath = join(dir, 'input.pdf')
    const outPrefix = join(dir, 'page')
    await writeFile(inputPath, bytes)
    let totalPages: number
    try {
      const { stdout } = await execFileAsync('pdfinfo', [inputPath], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })
      const match = stdout.match(/^Pages:\s+(\d+)/m)
      totalPages = match ? Number(match[1]) : 0
      if (!Number.isInteger(totalPages) || totalPages < 1) {
        return { ok: false, status: 422, error: 'TransformationNotSupported', message: 'Failed to determine PDF page count' }
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 422, error: 'TransformationNotSupported', message: `PDF inspection unavailable: ${msg}` }
    }
    if (page > totalPages) {
      return { ok: false, status: 400, error: 'InvalidRequest', message: `Requested page ${page} exceeds total pages (${totalPages})` }
    }
    try {
      await execFileAsync('pdftocairo', ['-png', '-singlefile', '-r', String(dpi), '-f', String(page), '-l', String(page), inputPath, outPrefix])
      const pngBytes = new Uint8Array(await readFile(`${outPrefix}.png`))
      return { ok: true, totalPages, pngBytes }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 422, error: 'TransformationNotSupported', message: `PDF rendering unavailable: ${msg}` }
    }
  })
}

async function inspectVideoLocal(
  bytes: Uint8Array,
): Promise<{ ok: true; meta: { width: number; height: number; duration: number; codec?: string; format?: string } } | LocalMediaFailure> {
  return await withTempMediaDir(async (dir) => {
    const inputPath = join(dir, 'input.bin')
    await writeFile(inputPath, bytes)
    try {
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        inputPath,
      ], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })
      const parsed = JSON.parse(stdout) as {
        streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>
        format?: { duration?: string; format_name?: string }
      }
      const videoStream = parsed.streams?.find((s) => s.codec_type === 'video')
      const duration = Number(parsed.format?.duration ?? 0)
      return {
        ok: true,
        meta: {
          width: Number(videoStream?.width ?? 0),
          height: Number(videoStream?.height ?? 0),
          duration: Number.isFinite(duration) ? duration : 0,
          ...(videoStream?.codec_name ? { codec: videoStream.codec_name } : {}),
          ...(parsed.format?.format_name ? { format: parsed.format.format_name.split(',')[0] } : {}),
        },
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 422, error: 'TransformationNotSupported', message: `Video inspection unavailable: ${msg}` }
    }
  })
}

async function extractVideoFrameLocal(
  bytes: Uint8Array,
  second: number,
): Promise<{ ok: true; pngBytes: Uint8Array; meta: { width: number; height: number; duration: number } | null } | LocalMediaFailure> {
  return await withTempMediaDir(async (dir) => {
    const inputPath = join(dir, 'input.bin')
    await writeFile(inputPath, bytes)
    let meta: { width: number; height: number; duration: number } | null = null
    try {
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        inputPath,
      ], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })
      const parsed = JSON.parse(stdout) as {
        streams?: Array<{ codec_type?: string; width?: number; height?: number }>
        format?: { duration?: string }
      }
      const videoStream = parsed.streams?.find((s) => s.codec_type === 'video')
      const duration = Number(parsed.format?.duration ?? 0)
      meta = {
        width: Number(videoStream?.width ?? 0),
        height: Number(videoStream?.height ?? 0),
        duration: Number.isFinite(duration) ? duration : 0,
      }
    } catch {
      meta = null
    }
    try {
      const { stdout } = await execFileAsync('ffmpeg', [
        '-y',
        '-ss', String(second),
        '-i', inputPath,
        '-frames:v', '1',
        '-f', 'image2pipe',
        '-vcodec', 'png',
        'pipe:1',
      ], { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })
      return { ok: true, pngBytes: new Uint8Array(stdout), meta }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 422, error: 'TransformationNotSupported', message: `Video frame extraction unavailable: ${msg}` }
    }
  })
}
