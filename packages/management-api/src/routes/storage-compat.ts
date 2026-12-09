import { TusChunkError, TusStore, SignedStore, startStorageCleanupJob } from "../services/storage-store";
/**
 * Supabase-JS SDK Compatible Storage Routes
 * 
 * These routes implement the exact HTTP API that @supabase/supabase-js expects
 * when calling supabase.storage.from('bucket').upload/download/list/remove etc.
 * 
 * In the Supabase architecture, the SDK sends requests to:
 *   POST   /storage/v1/object/:bucket/:path          → upload
 *   PUT    /storage/v1/object/:bucket/:path          → upsert
 *   GET    /storage/v1/object/public/:bucket/:path   → download (public)
 *   GET    /storage/v1/object/authenticated/:bucket/* → download (authenticated)
 *   GET    /storage/v1/object/sign/:bucket/*         → signed URL download
 *   DELETE /storage/v1/object/:bucket                → delete (batch)
 *   POST   /storage/v1/object/list/:bucket           → list files
 *   POST   /storage/v1/object/move                   → move/rename
 *   POST   /storage/v1/object/copy                   → copy
 *   GET    /storage/v1/bucket                        → list buckets
 *   POST   /storage/v1/bucket                        → create bucket
 *   GET    /storage/v1/bucket/:id                    → get bucket
 *   PUT    /storage/v1/bucket/:id                    → update bucket
 *   DELETE /storage/v1/bucket/:id                    → delete bucket
 * 
 * The public gateway preserves the /storage/v1 prefix before forwarding to this service.
 *
 * This file is mounted as a SEPARATE Elysia instance at /storage/v1 prefix
 * to coexist with the existing management-level storage routes. The unprefixed
 * registration is kept for older generated gateways that stripped /storage/v1.
 */
import { Elysia, t, status } from "elysia";
import { StorageService } from "../services/storage.service";
import { StorageVectorError, StorageVectorService } from "../services/storage-vector.service";
import { StorageRLS, mockObjects, normalizeStorageObjectSize } from "../services/storage-rls";
import { loadTenantCapacityBudget, storageCapacityRejection } from "../services/tenant-capacity";
import {
    deleteExactVersion,
    ensureStorageVersioningSchema,
    getLifecycleConfiguration,
    getObjectVersion,
    getVersionDownloadResponse,
    getVersionInfo,
    normalizeVersioningStatus,
    purgeBucketVersions,
    validateLifecycleConfiguration,
} from "../services/storage-versioning";
import {
    ImageTransformRequestError,
    imageTransformEtag,
    imageTransformOutputContentType,
    imageTransformUsesAccept,
    PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL,
    runImageTransformWithRequest,
} from "../services/image-transform.service";
import { storagePostprocessService } from "../services/storage-postprocess.service";
import { logger } from "../utils/logger";
import { config } from "../config";
import { matchProjectRefFromHost } from "../utils/project-routing";
import { resolveProjectApiKey } from "../utils/project-auth";
import {
    buildSignedPath,
    getRequestOrigin,
    getUploadMetadata,
    hasTransformQuery,
    isLoopbackHost,
    isMimeAllowed,
    isMultipartContentType,
    normalizeListInteger,
    parseAllowedMimeTypes,
    parseContentLength,
    parseFileSizeLimit,
    readUploadBody,
    resolveContentEncoding,
    resolveDownloadContentType,
    setDownloadDisposition,
    signedUploadMatches,
    signedUrlPayload,
    verifyLegacySignedToken,
} from "./storage-compat.helpers";
import { requireProjectOrAdminAuth } from "../middleware/auth";

const DEFAULT_TUS_MAX_SIZE_BYTES = 500 * 1024 * 1024;
const DEFAULT_STORAGE_UPLOAD_MAX_BYTES = 500 * 1024 * 1024;
const configuredStorageUploadMax = Number(process.env.STORAGE_UPLOAD_MAX_BYTES);
const STORAGE_UPLOAD_MAX_BYTES = Math.min(
    config.maxRequestBodySize,
    Number.isSafeInteger(configuredStorageUploadMax) && configuredStorageUploadMax > 0
        ? configuredStorageUploadMax
        : DEFAULT_STORAGE_UPLOAD_MAX_BYTES,
);
const TUS_MAX_SIZE = Number(process.env.TUS_MAX_SIZE || DEFAULT_TUS_MAX_SIZE_BYTES);
const TUS_MAX_CHUNK_SIZE = Number(process.env.TUS_MAX_CHUNK_SIZE || Math.min(TUS_MAX_SIZE, 16 * 1024 * 1024));
const STORAGE_BATCH_CONCURRENCY = Math.max(1, Number(process.env.STORAGE_BATCH_CONCURRENCY || 12));

function isBucketNotEmpty(error: unknown): error is Error {
    return error instanceof Error && error.message === "Bucket is not empty";
}

import { createHash, createHmac, randomUUID } from "crypto";

async function mapWithConcurrency<T, R>(
    items: T[],
    concurrency: number,
    mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, items.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            results[index] = await mapper(items[index], index);
        }
    }));
    return results;
}

/**
 * Get the signing secret for a specific tenant (project ref).
 * Falls back to global signing secret if tenant-specific one is not available.
 */
async function getSigningSecretForTenant(ref: string): Promise<string | null> {
    const tenantSecret = await StorageRLS.getTenantJwtSecret(ref).catch(() => null);
    if (tenantSecret) return tenantSecret;

    if (config.storageSigningSecret) {
        return createHmac('sha256', config.storageSigningSecret).update(ref).digest('hex');
    }

    if ((process.env.NODE_ENV === 'test' || process.env.BUN_ENV === 'test') && config.jwtSecret) {
        return createHmac('sha256', config.jwtSecret).update(ref).digest('hex');
    }

    return null;
}

import { jwtVerify } from "jose";

async function generateSignedToken(ref: string, bucket: string, path: string, expiresAt: number, versionId?: string): Promise<string> {
    const secret = await getSigningSecretForTenant(ref);
    if (!secret) throw new Error('Storage signing secret unavailable');
    const payload = signedUrlPayload(ref, bucket, path, expiresAt, versionId);
    const hmac = createHmac('sha256', secret);
    hmac.update(payload);
    return hmac.digest('hex');
}

/**
 * Verify a signed token against path + expiry.
 */
async function verifySignedToken(ref: string, bucket: string, path: string, token: string, expiresAt?: number, versionId?: string): Promise<boolean> {
    try {
        const secret = await getSigningSecretForTenant(ref);
        if (!secret) return false;

        if (expiresAt && expiresAt < Math.floor(Date.now() / 1000)) return false;
        if (verifyLegacySignedToken(secret, ref, bucket, path, token, expiresAt, Math.floor(Date.now() / 1000), versionId)) return true;

        const { payload } = await jwtVerify(token, new TextEncoder().encode(secret));
        return payload.url === `${bucket}/${path}` && payload.ref === ref
            && payload.versionId === versionId;
    } catch {
        return false;
    }
}

/**
 * Extract project ref from request.
 * The public gateway forwards the x-project-ref header; also fall back to apikey-based lookup.
 */
async function resolveProjectRefFromApiKey(key: string): Promise<string> {
    if (!key) return '';
    try {
        const { resolveProjectRefFromApiKey: resolveActiveProjectRefFromApiKey } = await import('../utils/project-auth');
        return (await resolveActiveProjectRefFromApiKey(key, { includeProvisioning: true })) || '';
    } catch {}
    return '';
}

export const storageCompatInternals = {
    resolveProjectRefFromApiKey,
};

function hostBelongsToBaseDomain(host: string): boolean {
    const baseDomain = config.baseDomain?.toLowerCase();
    if (!baseDomain || !host) return false;
    return host === baseDomain || host.endsWith(`.${baseDomain}`);
}

async function resolveProjectRefFromHeaderAndHost(ref: string, host: string): Promise<string> {
    if (!ref || !host) return '';
    try {
        const { sql } = await import('../db');
        const rows = await sql`
            SELECT ref, config
            FROM projects
            WHERE ref = ${ref}
              AND deleted_at IS NULL
              AND lower(status) IN ('active', 'creating')
            LIMIT 1
        `;
        if (
            rows.length > 0 &&
            String(rows[0].ref) === ref &&
            (isLoopbackHost(host) || matchProjectRefFromHost(host, ref, rows[0].config))
        ) {
            return ref;
        }
    } catch (error: unknown) {
        logger.warn("[StorageCompat] Failed to validate project header host binding", {
            ref,
            host,
            error: error instanceof Error ? error.message : String(error),
        });
        return '';
    }

    if (config.baseDomain && host === `${ref}.api.${config.baseDomain}`) {
        return ref;
    }

    return '';
}

async function getProjectRef(headers: Record<string, string | undefined>): Promise<string> {
    const auth = headers['authorization'] || '';
    const key = headers['apikey'] || '';
    const host = headers['host']?.replace(/:\d+$/, '') || '';
    const headerRef = headers['x-project-ref'] || headers['x-supabase-project'] || '';

    if ((process.env.BUN_ENV === 'test' || process.env.NODE_ENV === 'test') && isLoopbackHost(host)) {
        if (key === 'test-token' || auth === 'Bearer test-token') {
             return 'test_mock';
        }
    }

    const apiKeyRef = await storageCompatInternals.resolveProjectRefFromApiKey(key);
    if (!apiKeyRef) {
        return await resolveProjectRefFromHeaderAndHost(headerRef, host);
    }

    if (headerRef && apiKeyRef !== headerRef) return '';

    if (host) {
        try {
            const { sql } = await import('../db');
            const rows = await sql`
                SELECT ref, config
                FROM projects
                WHERE deleted_at IS NULL
                  AND lower(status) IN ('active', 'creating')
            `;
            const matchedProject = rows.find((row: { ref?: unknown; config?: unknown }) =>
                matchProjectRefFromHost(host, String(row.ref || ""), row.config),
            );
            if (matchedProject) {
                return String(matchedProject.ref) === apiKeyRef ? apiKeyRef : '';
            }
        } catch (error: unknown) {
            logger.warn("[StorageCompat] Failed to validate API key host binding", {
                apiKeyRef,
                host,
                error: error instanceof Error ? error.message : String(error),
            });
            if (!hostBelongsToBaseDomain(host)) return '';
        }

        if (hostBelongsToBaseDomain(host)) {
            const hostRef = host.split('.')[0];
            if (hostRef && apiKeyRef !== hostRef) return '';
        }
    }

    return apiKeyRef;
}

async function serveVersionDownload(
    ref: string,
    bucket: string,
    filePath: string,
    versionId: string,
    query: Record<string, unknown>,
    set: { headers: Record<string, string> },
    cacheControl: string,
): Promise<Response | null> {
    const info = await getVersionInfo(ref, bucket, filePath, versionId);
    const res = await getVersionDownloadResponse(ref, bucket, filePath, versionId);
    if (!info || !res) return null;
    set.headers['Content-Type'] = resolveDownloadContentType(res, info);
    const contentEncoding = resolveContentEncoding(info);
    if (contentEncoding) set.headers['Content-Encoding'] = contentEncoding;
    set.headers['Cache-Control'] = cacheControl;
    const contentLength = res.headers?.get('Content-Length');
    if (contentLength) set.headers['Content-Length'] = contentLength;
    const etag = res.headers?.get('ETag') || (info.id ? `"${String(info.id)}"` : undefined);
    if (etag) set.headers['ETag'] = etag;
    const lastModified = res.headers?.get('Last-Modified') || info.updated_at || info.created_at;
    if (lastModified) set.headers['Last-Modified'] = new Date(lastModified as string | number).toUTCString();
    setDownloadDisposition(query as Record<string, string | undefined>, filePath, set);
    if (!res.body) return new Response(null, { status: 502 });
    return new Response(res.body);
}

async function requireVectorServiceRole(
    ref: string,
    headers: Record<string, string | undefined>,
): Promise<void> {
    const bearer = (headers.authorization || '').replace(/^Bearer\s+/i, '');
    const candidates = [headers.apikey, bearer].filter((value): value is string => Boolean(value));
    if (
        ref === 'test_mock' &&
        (process.env.BUN_ENV === 'test' || process.env.NODE_ENV === 'test') &&
        candidates.includes('test-token')
    ) {
        return;
    }

    for (const candidate of candidates) {
        const apiKey = await resolveProjectApiKey(candidate, { includeProvisioning: true });
        if (apiKey?.ref === ref && (apiKey.kind === 'service_role' || apiKey.kind === 'secret')) return;
    }

    if (bearer) {
        try {
            const payload = await StorageRLS.verifyToken(ref, bearer) as Record<string, unknown>;
            if (payload.role === 'service_role' && payload.__allow_service_role === true) return;
        } catch {}
    }

    throw new StorageVectorError(
        'Vector storage requires a service_role or secret API key',
        403,
        'AccessDeniedException',
    );
}

async function runVectorOperation<T>(
    headers: Record<string, string | undefined>,
    operation: (ref: string) => Promise<T>,
) {
    const ref = await getProjectRef(headers);
    if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
    try {
        await requireVectorServiceRole(ref, headers);
        return await operation(ref);
    } catch (error: unknown) {
        if (error instanceof StorageVectorError) {
            return status(error.statusCode, {
                statusCode: String(error.statusCode),
                error: error.code,
                message: error.message,
            });
        }
        logger.error('[StorageCompat] Vector operation failed', {
            ref,
            error: error instanceof Error ? error.message : String(error),
        });
        return status(500, {
            statusCode: "500",
            error: 'InternalError',
            message: 'Vector storage operation failed',
        });
    }
}

function vectorInputRecord(input: unknown): Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new StorageVectorError('request body must be an object', 400, 'ValidationException');
    }
    return input as Record<string, unknown>;
}

function requiredVectorString(input: unknown, key: string): string {
    const value = vectorInputRecord(input)[key];
    if (typeof value !== 'string') {
        throw new StorageVectorError(`${key} must be a string`, 400, 'ValidationException');
    }
    return value;
}

function optionalVectorString(input: unknown, key: string): string | undefined {
    const value = vectorInputRecord(input)[key];
    if (value === undefined) return undefined;
    return requiredVectorString(input, key);
}

function requiredVectorNumber(input: unknown, key: string): number {
    const value = vectorInputRecord(input)[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new StorageVectorError(`${key} must be a finite number`, 400, 'ValidationException');
    }
    return value;
}

function optionalVectorNumber(input: unknown, key: string): number | undefined {
    if (vectorInputRecord(input)[key] === undefined) return undefined;
    return requiredVectorNumber(input, key);
}

function optionalVectorAlgorithm(input: unknown): 'hnsw' | 'ivfflat' | undefined {
    const value = optionalVectorString(input, 'indexAlgorithm');
    if (value === undefined) return undefined;
    if (value !== 'hnsw' && value !== 'ivfflat') {
        throw new StorageVectorError("indexAlgorithm must be 'hnsw' or 'ivfflat'", 400, 'ValidationException');
    }
    return value;
}

function optionalVectorBoolean(input: unknown, key: string): boolean {
    const value = vectorInputRecord(input)[key];
    if (value === undefined) return false;
    if (typeof value !== 'boolean') {
        throw new StorageVectorError(`${key} must be a boolean`, 400, 'ValidationException');
    }
    return value;
}

// ── Supabase SDK-Compatible Routes ────────────────────────────────
// These are mounted directly by the public gateway at /storage/v1.
// So these routes see paths starting from /object/..., /bucket/..., /render/...

// Auto-cleanup abandoned uploads every 10 minutes
startStorageCleanupJob();
const STORAGE_CORS_ALLOW_HEADERS = [
    "Accept", "Accept-Language", "Authorization", "Content-Language", "Content-Type",
    "apikey", "x-client-info", "x-project-ref", "X-Api-Version", "x-supabase-api-version",
    "Prefer", "Content-Profile", "accept-profile", "Range", "Range-Unit",
    "x-upsert", "Cache-Control", "x-retry-count", "x-metadata",
    "upload-length", "upload-offset", "upload-metadata", "tus-resumable",
    "x-supacloud-async", "x-supacloud-timeout", "x-supacloud-retries",
    "x-supacloud-idempotency-key", "x-supacloud-function-version",
    "x-supacloud-trace-id", "x-supacloud-correlation-id",
].join(", ");

const STORAGE_CORS_EXPOSE_HEADERS = [
    "Content-Length", "Content-Range", "X-Content-Range", "X-JSON", "ETag",
    "x-supabase-api-version", "X-Client-Info", "Prefer",
    "Content-Profile", "accept-profile", "Range", "Range-Unit",
    "X-Relay-Error", "link", "x-total-count",
    "Tus-Resumable", "Tus-Version", "Tus-Extension", "Tus-Max-Size",
    "Upload-Offset", "Upload-Length", "Location",
].join(", ");

const TUS_OWNER_PREFIX = "tus-owner-v1:";

async function tusOwner(ref: string, token: string | undefined): Promise<string | null> {
    let identity: string[];
    if (!token) {
        identity = ["anonymous"];
    } else {
        try {
            const claims = await StorageRLS.verifyToken(ref, token);
            identity = "role" in claims && claims.role === "authenticated" && typeof claims.sub === "string" && claims.sub
                ? ["authenticated", typeof claims.iss === "string" ? claims.iss : "", claims.sub]
                : ["credential", token.replace(/^Bearer\s+/i, "")];
        } catch {
            return null;
        }
    }
    return TUS_OWNER_PREFIX + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

async function authorizeTusSession(
    ref: string,
    upload: { ref: string; auth_token?: string },
    token: string | undefined,
): Promise<{ upsert: boolean } | null> {
    if (upload.ref !== ref) return null;
    const owner = await tusOwner(ref, token);
    if (!owner) return null;
    const stored = upload.auth_token || "";
    if (stored === `${owner}:insert`) return { upsert: false };
    if (stored === `${owner}:upsert`) return { upsert: true };
    // In-flight uploads created by older releases can continue with the original credential.
    return !stored.startsWith(TUS_OWNER_PREFIX) && stored === (token || "") ? { upsert: true } : null;
}

export const storageCompatRoutes = new Elysia({ prefix: "" })

    // ── CORS: Storage API must manage its own CORS response headers ──
    // Caddy gateway enables preserveUpstreamCors on storage routes and no longer strips upstream CORS headers.
    // Set CORS headers for all Storage API responses to ensure cross-origin access (especially image loads from public buckets) works properly.
    .options('/*', ({ headers, set }) => {
        const origin = headers['origin'] || headers['Origin'] || '';
        if (origin) {
            set.headers['Access-Control-Allow-Origin'] = origin;
            set.headers['Access-Control-Allow-Credentials'] = 'true';
            set.headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD';
            set.headers['Access-Control-Allow-Headers'] = STORAGE_CORS_ALLOW_HEADERS;
            set.headers['Access-Control-Expose-Headers'] = STORAGE_CORS_EXPOSE_HEADERS;
            set.headers['Access-Control-Max-Age'] = '86400';
            set.headers['Vary'] = 'Origin, Access-Control-Request-Headers, Accept-Encoding';
        }
        set.status = 204;
        return '';
    })
    .onAfterHandle(({ headers, set }) => {
        const origin = headers['origin'] || headers['Origin'] || '';
        if (origin && !set.headers['Access-Control-Allow-Origin']) {
            set.headers['Access-Control-Allow-Origin'] = origin;
            set.headers['Access-Control-Allow-Credentials'] = 'true';
            set.headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD';
            set.headers['Access-Control-Allow-Headers'] = STORAGE_CORS_ALLOW_HEADERS;
            set.headers['Access-Control-Expose-Headers'] = STORAGE_CORS_EXPOSE_HEADERS;
            set.headers['Access-Control-Max-Age'] = '86400';
            set.headers['Vary'] = 'Origin, Access-Control-Request-Headers, Accept-Encoding';
        }
    })

    // ── Origin Guard: reject requests without a valid project reference ──
    // Storage compat routes rely on gateway-injected x-project-ref.
    // If accessed directly (bypassing the gateway), getProjectRef returns '' and each
    // route already returns 400 "Missing tenant reference". This guard adds
    // defense-in-depth logging for monitoring direct-access attempts.
    .onBeforeHandle(async ({ headers, request }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) {
            logger.warn('[StorageCompat] Request without project ref detected', {
                url: request.url,
                remoteAddr: request.headers.get('x-forwarded-for') || 'unknown',
            });
            return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing or invalid project reference' });
        }
    })
    
    // Inject standard Supabase compatibility headers on all API responses
    .onAfterHandle(({ set }) => {
        set.headers['x-supabase-api-version'] = new Date().toISOString().slice(0, 10).replace(/-/g, '').substring(0, 8);
        set.headers['sb-gateway-version'] = '1.0.0';
    })

    // Keep the Supabase-compatible health path inside the tenant-bound storage
    // surface so it cannot fall through to the Web Console SPA catch-all.
    .get('/status', { detail: { tags: ["storage"], summary: "Get storage service status" } }, async () => {
        return await StorageService.getStatus();
    })

    // GET /constraints â Storage upload size and protocol constraints
    .get('/constraints', { detail: { tags: ["storage"], summary: "Get storage upload size and protocol constraints" } }, async () => {
        return {
            max_upload_size_bytes: STORAGE_UPLOAD_MAX_BYTES,
            max_upload_size_mb: Math.floor(STORAGE_UPLOAD_MAX_BYTES / (1024 * 1024)),
            tus_max_size_bytes: TUS_MAX_SIZE,
            tus_chunk_max_size_bytes: TUS_MAX_CHUNK_SIZE,
            streaming_upload_supported: true,
        };
    })

    // ════════════════════════════════════════════════════════
    // BUCKET Operations
    // ════════════════════════════════════════════════════════

    // GET /bucket — List all buckets
    .get('/bucket', {
        detail: { tags: ["storage"], summary: "List storage buckets" },
    }, async ({ headers, query }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];
        
        try {
            const options = {
                limit: query.limit !== undefined ? normalizeListInteger(query.limit, 100, 1, 1000) : undefined,
                offset: query.offset !== undefined ? normalizeListInteger(query.offset, 0, 0, Number.MAX_SAFE_INTEGER) : undefined,
                search: (query.search as string) || undefined,
                sortBy: query.sortColumn ? { column: query.sortColumn as string, order: (query.sortOrder as string) || 'asc' } : undefined
            };
            const buckets = await StorageRLS.listLogicalBuckets(ref, auth, options);
            return buckets.map(b => ({
                id: b.id,
                name: b.name,
                owner: '',
                public: (b.public as boolean) ?? false,
                created_at: (b.created_at as string) || new Date().toISOString(),
                updated_at: (b.updated_at as string) || new Date().toISOString(),
                file_size_limit: b.file_size_limit || null,
                allowed_mime_types: b.allowed_mime_types || null,
                versioning_status: (b.versioning_status as string) || 'DISABLED',
                type: (b.type as string) || 'STANDARD',
            }));
        } catch (e: unknown) {
            return status(403, { statusCode: "403", error: 'Forbidden', message: e instanceof Error ? e.message : 'Access Denied' });
        }
    })

    // POST /bucket — Create a bucket  
    .post('/bucket', {
        body: t.Object({
            id: t.Optional(t.String()),
            name: t.Optional(t.String()),
            public: t.Optional(t.Boolean()),
            type: t.Optional(t.String()),
            fileSizeLimit: t.Optional(t.Union([t.String(), t.Number(), t.Null()])),
            allowedMimeTypes: t.Optional(t.Union([t.Array(t.String()), t.Null()])),
            file_size_limit: t.Optional(t.Union([t.String(), t.Number(), t.Null()])),
            allowed_mime_types: t.Optional(t.Union([t.Array(t.String()), t.Null()])),
            versioning_status: t.Optional(t.String()),
            versioningStatus: t.Optional(t.String())
        }),
        detail: { tags: ["storage"], summary: "Create a storage bucket" },
    }, async ({ headers, body }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        
        const auth = headers['authorization'];
        const name = body.name || ref;
        const bucketId = String(body.id || name);
        const isPublic = body.public === true;
        let versioningStatus;
        try {
            versioningStatus = normalizeVersioningStatus(body.versioning_status ?? body.versioningStatus, 'create');
        } catch (error: unknown) {
            return status(400, { statusCode: "400", error: 'Bad Request', message: error instanceof Error ? error.message : 'Invalid versioning status' });
        }
        if (ref !== 'test_mock') await ensureStorageVersioningSchema(ref);
        
        // Parse file size limit (e.g. '1mb', '1kb', '50mb')
        const rawFileSizeLimit = body.file_size_limit !== undefined ? body.file_size_limit : body.fileSizeLimit;
        const fileSizeLimit = parseFileSizeLimit(rawFileSizeLimit);
        
        const rawAllowedMimeTypes = body.allowed_mime_types !== undefined ? body.allowed_mime_types : body.allowedMimeTypes;
        const allowedMimeTypes = parseAllowedMimeTypes(rawAllowedMimeTypes);

        // 1. Register bucket in Postgres `storage.buckets` subject to RLS BEFORE allocating in S3
        try {
            await StorageRLS.registerLogicalBucket(ref, auth, bucketId, String(name), isPublic, fileSizeLimit, allowedMimeTypes, versioningStatus);
        } catch (err: unknown) {
            return status(403, { statusCode: "403", error: 'Forbidden', message: err instanceof Error ? err.message : 'Access Denied' });
        }
        
        // 2. Create S3 namespace
        const result = await StorageService.createBucket(ref, bucketId);
        if (!result.success) {
            await StorageRLS.rollbackLogicalBucket(ref, bucketId);
            return status(500, { statusCode: "500", error: 'Internal', message: result.error || 'Failed to create bucket in S3 layer' });
        }
        
        return {
            id: bucketId,
            name,
            public: isPublic,
            file_size_limit: fileSizeLimit,
            allowed_mime_types: allowedMimeTypes,
            versioning_status: versioningStatus,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            type: body.type || 'STANDARD',
        };
    })

    // GET /bucket/:id — Get bucket details
    .get('/bucket/:id', {
        detail: { tags: ["storage"], summary: "Get bucket details" },
    }, async ({ params, headers }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];

        try {
            const bucket = await StorageRLS.getLogicalBucket(ref, params.id, auth);
            if (!bucket) {
                return status(404, { statusCode: "404", error: 'Not Found', message: 'The resource was not found' });
            }

            return {
                id: params.id,
                name: (bucket.name as string) || params.id,
                owner: bucket.owner || '',
                public: (bucket.public as boolean) ?? false,
                created_at: (bucket.created_at as string) || new Date().toISOString(),
                updated_at: (bucket.updated_at as string) || new Date().toISOString(),
                file_size_limit: bucket.file_size_limit || null,
                allowed_mime_types: bucket.allowed_mime_types || null,
                versioning_status: (bucket.versioning_status as string) || 'DISABLED',
                type: (bucket.type as string) || 'STANDARD',
            };
        } catch (e: unknown) {
             return status(403, { statusCode: "403", error: 'Forbidden', message: e instanceof Error ? e.message : 'Access Denied' });
        }
    })

    // DELETE /bucket/:id — Delete bucket
    
    // PUT /bucket/:id — Update bucket
    .put('/bucket/:id', {
        body: t.Object({
            name: t.Optional(t.String()),
            public: t.Optional(t.Boolean()),
            fileSizeLimit: t.Optional(t.Union([t.String(), t.Number(), t.Null()])),
            allowedMimeTypes: t.Optional(t.Union([t.Array(t.String()), t.Null()])),
            file_size_limit: t.Optional(t.Union([t.String(), t.Number(), t.Null()])),
            allowed_mime_types: t.Optional(t.Union([t.Array(t.String()), t.Null()])),
            versioning_status: t.Optional(t.String()),
            versioningStatus: t.Optional(t.String())
        }),
        detail: { tags: ["storage"], summary: "Update bucket settings" },
    }, async ({ params, headers, body }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];

        try {
            const current = await StorageRLS.getLogicalBucket(ref, params.id, auth);
            if (!current) {
                return status(404, { statusCode: "404", error: 'Not Found', message: 'The resource was not found' });
            }

            const name = String(body.name || current.name || params.id);
            const isPublic = body.public === undefined ? Boolean(current.public) : body.public === true;
            const rawFileSizeLimit = body.file_size_limit !== undefined ? body.file_size_limit : body.fileSizeLimit;
            const fileSizeLimit = parseFileSizeLimit(rawFileSizeLimit ?? current.file_size_limit ?? null);
            const rawAllowedMimeTypes = body.allowed_mime_types !== undefined ? body.allowed_mime_types : body.allowedMimeTypes;
            const allowedMimeTypes = parseAllowedMimeTypes(rawAllowedMimeTypes) ?? parseAllowedMimeTypes(current.allowed_mime_types);
            const rawVersioning = body.versioning_status ?? body.versioningStatus;
            let versioningStatus;
            try {
                versioningStatus = rawVersioning === undefined
                    ? undefined
                    : normalizeVersioningStatus(rawVersioning, 'update');
            } catch (error: unknown) {
                return status(400, { statusCode: "400", error: 'Bad Request', message: error instanceof Error ? error.message : 'Invalid versioning status' });
            }
            if (ref !== 'test_mock') await ensureStorageVersioningSchema(ref);
            
            await StorageRLS.registerLogicalBucket(ref, auth, params.id, name, isPublic, fileSizeLimit, allowedMimeTypes, versioningStatus);

            return { message: "Successfully updated" };
        } catch (e: unknown) {
            return status(403, { statusCode: "403", error: 'Forbidden', message: e instanceof Error ? e.message : 'Access Denied' });
        }
    })

    // GET /bucket/:id/lifecycle — Get lifecycle rules for noncurrent object versions
    .get('/bucket/:id/lifecycle', {
        detail: { tags: ["storage"], summary: "Get bucket lifecycle configuration" },
    }, async ({ params, headers }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];
        const bucket = await StorageRLS.getLogicalBucket(ref, params.id, auth);
        if (!bucket) return status(404, { statusCode: "404", error: 'Not Found', message: 'The resource was not found' });
        if (ref === 'test_mock') {
            if (bucket.lifecycle_rules === undefined || bucket.lifecycle_rules === null) {
                return status(404, { statusCode: "404", error: 'NoSuchLifecycleConfiguration', message: 'The lifecycle configuration does not exist' });
            }
            return bucket.lifecycle_rules;
        }
        await ensureStorageVersioningSchema(ref);
        const lifecycle = await getLifecycleConfiguration(ref, params.id).catch((error: unknown) => {
            if (error instanceof Error && error.message === 'BUCKET_NOT_FOUND') return null;
            throw error;
        });
        if (!lifecycle) {
            return status(404, { statusCode: "404", error: 'NoSuchLifecycleConfiguration', message: 'The lifecycle configuration does not exist' });
        }
        return lifecycle;
    })

    // PUT /bucket/:id/lifecycle — Replace lifecycle rules for noncurrent object versions
    .put('/bucket/:id/lifecycle', {
        body: t.Unknown(),
        detail: { tags: ["storage"], summary: "Set bucket lifecycle configuration" },
    }, async ({ params, headers, body, set }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];
        const bucket = await StorageRLS.getLogicalBucket(ref, params.id, auth);
        if (!bucket) return status(404, { statusCode: "404", error: 'Not Found', message: 'The resource was not found' });
        try {
            const lifecycle = validateLifecycleConfiguration(body);
            await StorageRLS.setLifecycleRules(ref, auth, params.id, lifecycle);
            set.headers['x-supabase-api-version'] = '1';
            return lifecycle;
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : 'Invalid lifecycle configuration';
            if (message === 'BUCKET_NOT_FOUND') return status(404, { statusCode: "404", error: 'Not Found', message: 'The resource was not found' });
            return status(400, { statusCode: "400", error: 'Bad Request', message });
        }
    })

    // DELETE /bucket/:id/lifecycle — Remove lifecycle configuration
    .delete('/bucket/:id/lifecycle', {
        detail: { tags: ["storage"], summary: "Delete bucket lifecycle configuration" },
    }, async ({ params, headers }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];
        const bucket = await StorageRLS.getLogicalBucket(ref, params.id, auth);
        if (!bucket) return status(404, { statusCode: "404", error: 'Not Found', message: 'The resource was not found' });
        if (ref !== 'test_mock') await ensureStorageVersioningSchema(ref);
        await StorageRLS.deleteLifecycleRules(ref, auth, params.id).catch((error: unknown) => {
            if (!(error instanceof Error && error.message === 'BUCKET_NOT_FOUND')) throw error;
        });
        return { message: 'Successfully deleted' };
    })

    // POST /bucket/:id/empty — Empty bucket
    .post('/bucket/:id/empty', {
        detail: { tags: ["storage"], summary: "Empty bucket contents" },
    }, async ({ params, headers }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];

        try {
            // 1. Dry run to ensure user can empty this bucket
            await StorageRLS.emptyLogicalBucket(ref, auth, params.id, true);
        } catch (e: unknown) {
            return status(403, { statusCode: "403", error: 'Forbidden', message: e instanceof Error ? e.message : 'Access Denied' });
        }
        
        // 2. Clear physical storage
        const result = await StorageService.emptyBucket(ref, params.id);
        if (!result.success) return status(500, { statusCode: "500", error: 'Internal', message: result.error || 'Failed to empty bucket' });

        // 3. Purge noncurrent versions and their archived bytes
        try {
            await purgeBucketVersions(ref, params.id);
        } catch (error: unknown) {
            logger.error("Failed to purge bucket object versions", {
                ref,
                bucketId: params.id,
                error: error instanceof Error ? error.message : String(error),
            });
            return status(500, { statusCode: "500", error: 'Internal', message: 'Failed to purge object versions' });
        }
        
        // 4. Logical delete bucket
        await StorageRLS.emptyLogicalBucket(ref, auth, params.id, false);
        return { message: "Successfully emptied" };
    })

    .delete('/bucket/:id', {
        detail: { tags: ["storage"], summary: "Delete a bucket" },
    }, async ({ params, headers }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];

        try {
            // 1. Dry run to ensure bucket can be deleted
            await StorageRLS.deleteLogicalBucket(ref, auth, params.id, true);
        } catch (error: unknown) {
            if (isBucketNotEmpty(error)) {
                return status(409, { statusCode: "409", error: 'Conflict', message: error.message });
            }
            return status(403, { statusCode: "403", error: 'Forbidden', message: error instanceof Error ? error.message : 'Access Denied' });
        }
        
        // 2. Physical delete bucket
        const result = await StorageService.deleteBucket(ref, params.id);
        if (!result.success) {
            const statusCode = result.error === "Bucket is not empty" ? 409 : 500;
            return status(statusCode, {
                statusCode: String(statusCode),
                error: statusCode === 409 ? 'Conflict' : 'Internal',
                message: result.error || 'Bucket deletion outcome is unknown',
            });
        }
        
        // 3. Purge noncurrent versions and their archived bytes before cascading bucket metadata
        try {
            await purgeBucketVersions(ref, params.id);
        } catch (error: unknown) {
            logger.error("Failed to purge bucket object versions", {
                ref,
                bucketId: params.id,
                error: error instanceof Error ? error.message : String(error),
            });
            return status(500, { statusCode: "500", error: 'Internal', message: 'Failed to purge object versions' });
        }

        // 4. Logical delete bucket
        try {
            await StorageRLS.deleteLogicalBucket(ref, auth, params.id, false);
        } catch (error: unknown) {
            if (isBucketNotEmpty(error)) {
                return status(409, { statusCode: "409", error: 'Conflict', message: error.message });
            }
            logger.error("Storage bucket metadata deletion outcome is unknown", {
                ref,
                bucketId: params.id,
                error: error instanceof Error ? error.message : String(error),
            });
            return status(500, { statusCode: "500", error: 'Internal', message: 'Bucket deletion outcome is unknown' });
        }
        return { message: "Successfully deleted" };
    })

    // ════════════════════════════════════════════════════════
    // OBJECT UPLOAD — POST /object/:bucket/*
    // supabase.storage.from('bucket').upload('path/to/file', fileBody)
    // ════════════════════════════════════════════════════════

    .post('/object/:bucket/*', { parse: 'none', detail: { tags: ["storage"], summary: "Upload a file" } },
    async ({ params, headers, request, set }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        try {
            const contentType = headers['content-type'];
            const { fileData, fileMimeType, size, customMetadata } = await readUploadBody(request, contentType, headers["content-length"], STORAGE_UPLOAD_MAX_BYTES);
            const headerMetadata = getUploadMetadata(headers as Record<string, string | undefined>);
            const userMetadata: Record<string, unknown> = { ...headerMetadata, ...(customMetadata || {}) };
            const contentEncoding = headers['content-encoding']?.trim() || (customMetadata?.contentEncoding as string | undefined);
            if (contentEncoding) userMetadata.contentEncoding = contentEncoding;
            const upsert = headers['x-upsert'] === 'true';

            // Validate bucket constraints (file size limit, allowed mime types)
            const auth = headers['authorization'];
            const bucket = await StorageRLS.getLogicalBucket(ref, params.bucket, undefined, true);
            if (!bucket) return status(404, { statusCode: "404", error: 'Not Found', message: 'Bucket not found' });

            // Check file size limit
            if (bucket.file_size_limit && size > Number(bucket.file_size_limit)) {
                return status(413, { statusCode: "413", error: 'Payload too large', message: 'The object exceeded the maximum allowed size', max_bytes: Number(bucket.file_size_limit) });
            }
            const capacity = await storageCapacityRejection({ ref, bucket: params.bucket, objectName: filePath, additionalBytes: size });
            if (capacity) return status(capacity.status, capacity.body);

            // Check allowed mime types
            const allowedMimes = bucket.allowed_mime_types as string[] | null;
            if (allowedMimes && Array.isArray(allowedMimes) && allowedMimes.length > 0) {
                const uploadMime = headers['content-type']?.split(';')[0]?.trim() || fileMimeType;
                const effectiveMime = isMultipartContentType(contentType) ? fileMimeType : uploadMime;
                if (!isMimeAllowed(allowedMimes, effectiveMime)) {
                    return status(415, { statusCode: "415", error: 'Unsupported Media Type', message: `mime type ${effectiveMime} is not supported` });
                }
            }

            let cc = headers['cache-control'] || (userMetadata.cacheControl as string) || '3600';
            // Strip max-age= prefix if present — store raw seconds in metadata (official Supabase behavior)
            if (cc && cc.startsWith('max-age=')) cc = cc.replace('max-age=', '');
            const metadata = { mimetype: fileMimeType, size, cacheControl: cc, ...(contentEncoding ? { contentEncoding } : {}), userMetadata };
            const finalPermit = await StorageRLS.authorizeAction(
                ref, auth, 'upload', params.bucket, filePath, metadata, false, upsert, undefined, undefined,
                async () => {
                    const success = await StorageService.uploadFile(ref, params.bucket, filePath, fileData, fileMimeType);
                    if (!success) throw new Error('PHYSICAL_UPLOAD_FAILED');
                },
                upsert ? undefined : async () => {
                    await StorageService.deleteFile(ref, params.bucket, filePath);
                }
            );

            if (!finalPermit.permitted) {
                return status(
                    finalPermit.error === 'Bucket not found' || finalPermit.error === 'Object not found' ? 404 : (finalPermit.error === 'The resource already exists' ? 409 : (finalPermit.error === 'Failed to write physical object' ? 500 : 403)), 
                    { statusCode: finalPermit.error === 'Bucket not found' || finalPermit.error === 'Object not found' ? '404' : (finalPermit.error === 'The resource already exists' ? '409' : (finalPermit.error === 'Failed to write physical object' ? '500' : '403')), 
                      error: finalPermit.error === 'Object not found' ? 'Not Found' : (finalPermit.error === 'The resource already exists' ? 'Conflict' : (finalPermit.error === 'Failed to write physical object' ? 'Internal' : 'Forbidden')), 
                      message: finalPermit.error || 'Access Denied.' 
                    }
                );
            }

            void storagePostprocessService.onObjectUploaded(ref, {
                bucket: params.bucket,
                objectPath: filePath,
                declaredMime: fileMimeType,
                sizeBytes: size,
            });

            return {
                Id: `${params.bucket}/${filePath}`,
                Key: `${params.bucket}/${filePath}`,
            };
        } catch (err: unknown) {
            if (err instanceof Error && err.message === "UPLOAD_TOO_LARGE") {
                return status(413, { statusCode: "413", error: 'Payload too large', message: `Upload is limited to ${STORAGE_UPLOAD_MAX_BYTES} bytes`, max_bytes: STORAGE_UPLOAD_MAX_BYTES });
            }
            logger.error('SDK upload error:', { error: err instanceof Error ? err.message : String(err) });
            return status(500, { statusCode: "500", error: 'Internal', message: 'Upload failed' });
        }
    })

    // PUT /object/:bucket/* — Upsert (same as upload but always overwrites)
    .put('/object/:bucket/*', { parse: 'none', detail: { tags: ["storage"], summary: "Upsert a file" } },
    async ({ params, headers, request }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        try {
            const { fileData, fileMimeType, size, customMetadata } = await readUploadBody(request, headers['content-type'], headers["content-length"], STORAGE_UPLOAD_MAX_BYTES);
            const capacity = await storageCapacityRejection({ ref, bucket: params.bucket, objectName: filePath, additionalBytes: size });
            if (capacity) return status(capacity.status, capacity.body);
            const headerMetadata = getUploadMetadata(headers as Record<string, string | undefined>);
            const userMetadata: Record<string, unknown> = { ...headerMetadata, ...(customMetadata || {}) };
            const contentEncoding = headers['content-encoding']?.trim() || (customMetadata?.contentEncoding as string | undefined);
            if (contentEncoding) userMetadata.contentEncoding = contentEncoding;

            const auth = headers['authorization'];
            let cc = headers['cache-control'] || (userMetadata.cacheControl as string) || '3600';
            // Strip max-age= prefix if present — store raw seconds in metadata (official Supabase behavior)
            if (cc && cc.startsWith('max-age=')) cc = cc.replace('max-age=', '');
            const metadata = { mimetype: fileMimeType, size, cacheControl: cc, ...(contentEncoding ? { contentEncoding } : {}), userMetadata };
            // PUT essentially enforces upsert = true
            const finalPermit = await StorageRLS.authorizeAction(
                ref, auth, 'update', params.bucket, filePath, metadata, false, true, undefined, undefined,
                async () => {
                    const success = await StorageService.uploadFile(ref, params.bucket, filePath, fileData, fileMimeType);
                    if (!success) throw new Error('PHYSICAL_UPLOAD_FAILED');
                }
            );

            if (!finalPermit.permitted) return status(finalPermit.error === 'Bucket not found' || finalPermit.error === 'Object not found' ? 404 : (finalPermit.error === 'Failed to write physical object' ? 500 : 403), { statusCode: finalPermit.error === 'Bucket not found' || finalPermit.error === 'Object not found' ? '404' : (finalPermit.error === 'Failed to write physical object' ? '500' : '403'), error: finalPermit.error === 'Object not found' ? 'Not Found' : (finalPermit.error === 'Failed to write physical object' ? 'Internal' : 'Forbidden'), message: finalPermit.error || 'Access Denied.' });

            void storagePostprocessService.onObjectUploaded(ref, {
                bucket: params.bucket,
                objectPath: filePath,
                declaredMime: fileMimeType,
                sizeBytes: size,
            });

            return {
                Id: `${params.bucket}/${filePath}`,
                Key: `${params.bucket}/${filePath}`,
            };
        } catch (err: unknown) {
            if (err instanceof Error && err.message === "UPLOAD_TOO_LARGE") {
                return status(413, { statusCode: "413", error: 'Payload too large', message: `Upload is limited to ${STORAGE_UPLOAD_MAX_BYTES} bytes`, max_bytes: STORAGE_UPLOAD_MAX_BYTES });
            }
            return status(500, { statusCode: "500", error: 'Internal', message: 'Upsert failed' });
        }
    })

    // ════════════════════════════════════════════════════════
    // OBJECT DOWNLOAD — GET /object/public/:bucket/*
    // supabase.storage.from('bucket').getPublicUrl('path')
    // ════════════════════════════════════════════════════════

    .get('/object/public/:bucket/*', {
        detail: { tags: ["storage"], summary: "Download public file" },
    }, async ({ params, headers, set, query }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        const bucket = await StorageRLS.getLogicalBucket(ref, params.bucket, undefined, true);
        if (!bucket || !bucket.public) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Bucket is not public' });

        const quarantine = await storagePostprocessService.isObjectQuarantined(ref, params.bucket, filePath);
        if (quarantine.quarantined) {
            return status(423, { statusCode: "423", error: 'Locked', message: quarantine.reason || 'Object is quarantined' });
        }

        // If transform params are present, proxy to the image service
        if (hasTransformQuery(query as Record<string, unknown>)) {
            return proxyToImageTransform(ref, params.bucket, filePath, query, set as { headers: Record<string, string> }, true, headers.accept);
        }

        const versionId = typeof query.versionId === 'string' ? query.versionId : undefined;
        if (versionId) {
            try {
                const versionResponse = await serveVersionDownload(
                    ref, params.bucket, filePath, versionId, query as Record<string, unknown>,
                    set as { headers: Record<string, string> }, 'public, max-age=3600',
                );
                if (!versionResponse) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object version not found' });
                return versionResponse;
            } catch {
                return status(500, { statusCode: "500", error: 'Internal', message: 'Download failed' });
            }
        }

        try {
            const info = await StorageRLS.getObjectInfo(ref, params.bucket, filePath, undefined, true);
            const rawCc = (info?.cache_control as string) || '3600';
            if (!(query as Record<string, string | undefined>).download) {
                const sidecar = await storagePostprocessService.resolveReadySidecar(ref, params.bucket, filePath, headers.accept);
                if (sidecar) {
                    const sidecarRes = await StorageService.getDownloadResponse(ref, sidecar.sidecarBucket, sidecar.sidecarPath);
                    if (sidecarRes?.body) {
                        set.headers['Content-Type'] = sidecar.contentType;
                        set.headers['Vary'] = 'Accept';
                        set.headers['X-SupaCloud-Sidecar'] = 'hit';
                        set.headers['Cache-Control'] = /^\d+$/.test(rawCc) ? `public, max-age=${rawCc}` : rawCc;
                        return new Response(sidecarRes.body);
                    }
                }
            }
            const res = await StorageService.getDownloadResponse(ref, params.bucket, filePath);
            if (!res) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found internally' });

            set.headers['Content-Type'] = resolveDownloadContentType(res, info);
            const contentEncoding = resolveContentEncoding(info);
            if (contentEncoding) set.headers['Content-Encoding'] = contentEncoding;
            set.headers['Cache-Control'] = /^\d+$/.test(rawCc) ? `public, max-age=${rawCc}` : rawCc;
            const contentLength = res.headers?.get('Content-Length');
            if (contentLength) set.headers['Content-Length'] = contentLength;
            const etag = res.headers?.get('ETag') || (info?.id ? `"${info.id}"` : undefined);
            if (etag) set.headers['ETag'] = etag;
            const lastModified = res.headers?.get('Last-Modified') || info?.updated_at || info?.created_at;
            if (lastModified) set.headers['Last-Modified'] = new Date(lastModified as string | number).toUTCString();
            setDownloadDisposition(query as Record<string, string | undefined>, filePath, set as { headers: Record<string, string> });
            if (!res.body) return new Response(null, { status: 502 });
            return new Response(res.body);
        } catch (err: unknown) {
            return status(500, { statusCode: "500", error: 'Internal', message: 'Download failed' });
        }
    })

    // GET /object/authenticated/:bucket/* — Download (requires auth)
    .get('/object/authenticated/:bucket/*', {
        detail: { tags: ["storage"], summary: "Download authenticated file" },
    }, async ({ params, headers, set, query }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        const auth = headers['authorization'];
        const versionId = typeof query.versionId === 'string' ? query.versionId : undefined;
        if (versionId) {
            const permittedVersion = await StorageRLS.authorizeObjectVersion(ref, auth, 'download', params.bucket, filePath, versionId);
            if (!permittedVersion) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object version not found' });
            try {
                const versionResponse = await serveVersionDownload(
                    ref, params.bucket, filePath, versionId, query as Record<string, unknown>,
                    set as { headers: Record<string, string> }, 'private, max-age=3600',
                );
                if (!versionResponse) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object version not found' });
                return versionResponse;
            } catch {
                return status(500, { statusCode: "500", error: 'Internal', message: 'Download failed' });
            }
        }

        const permitted = await StorageRLS.authorizeAction(ref, auth, 'download', params.bucket, filePath);
        if (!permitted.permitted) return status(permitted.error === 'Bucket not found' || permitted.error === 'Object not found' ? 404 : 403, { statusCode: permitted.error === 'Bucket not found' || permitted.error === 'Object not found' ? '404' : '403', error: permitted.error === 'Object not found' ? 'Not Found' : 'Forbidden', message: permitted.error || 'Access Denied.' });

        const quarantine = await storagePostprocessService.isObjectQuarantined(ref, params.bucket, filePath);
        if (quarantine.quarantined) {
            return status(423, { statusCode: "423", error: 'Locked', message: quarantine.reason || 'Object is quarantined' });
        }

        if (hasTransformQuery(query as Record<string, unknown>)) {
            return proxyToImageTransform(ref, params.bucket, filePath, query, set as { headers: Record<string, string> }, false, headers.accept);
        }

        try {
            if (!(query as Record<string, string | undefined>).download) {
                const sidecar = await storagePostprocessService.resolveReadySidecar(ref, params.bucket, filePath, headers.accept);
                if (sidecar) {
                    const sidecarRes = await StorageService.getDownloadResponse(ref, sidecar.sidecarBucket, sidecar.sidecarPath);
                    if (sidecarRes?.body) {
                        set.headers['Content-Type'] = sidecar.contentType;
                        set.headers['Vary'] = 'Accept';
                        set.headers['X-SupaCloud-Sidecar'] = 'hit';
                        set.headers['Cache-Control'] = 'private, max-age=3600';
                        return new Response(sidecarRes.body);
                    }
                }
            }
            const res = await StorageService.getDownloadResponse(ref, params.bucket, filePath);
            if (!res) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found internally' });

            const info = await StorageRLS.getObjectInfo(ref, params.bucket, filePath, undefined, true);
            set.headers['Content-Type'] = resolveDownloadContentType(res, info);
            const contentEncoding = resolveContentEncoding(info);
            if (contentEncoding) set.headers['Content-Encoding'] = contentEncoding;
            set.headers['Cache-Control'] = 'private, max-age=3600';
            const contentLength = res.headers?.get('Content-Length');
            if (contentLength) set.headers['Content-Length'] = contentLength;
            const etag = res.headers?.get('ETag') || (info?.id ? `"${info.id}"` : undefined);
            if (etag) set.headers['ETag'] = etag;
            const lastModified = res.headers?.get('Last-Modified') || info?.updated_at || info?.created_at;
            if (lastModified) set.headers['Last-Modified'] = new Date(lastModified as string | number).toUTCString();
            setDownloadDisposition(query as Record<string, string | undefined>, filePath, set as { headers: Record<string, string> });
            if (!res.body) return new Response(null, { status: 502 });
            return new Response(res.body);
        } catch (err: unknown) {
            return status(500, { statusCode: "500", error: 'Internal', message: 'Download failed' });
        }
    })

    
    // GET /object/info/:bucket/* — File metadata
    .get('/object/info/public/:bucket/*', {
        detail: { tags: ["storage"], summary: "Get public file metadata" },
    }, async ({ params, headers, query }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        
        const bucket = await StorageRLS.getLogicalBucket(ref, params.bucket, undefined, true);
        if (!bucket || !bucket.public) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Bucket is not public' });

        const versionId = typeof query.versionId === 'string' ? query.versionId : undefined;
        if (versionId) {
            const versionInfo = await getVersionInfo(ref, params.bucket, filePath, versionId);
            if (!versionInfo) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object version not found' });
            return versionInfo;
        }

        const info = await StorageRLS.getObjectInfo(ref, params.bucket, filePath, undefined, true);
        if (!info) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found' });

        return info;
    })
    .get('/object/info/:bucket/*', {
        detail: { tags: ["storage"], summary: "Get file metadata" },
    }, async ({ params, headers, query }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        const versionId = typeof query.versionId === 'string' ? query.versionId : undefined;
        if (versionId) {
            const permittedVersion = await StorageRLS.authorizeObjectVersion(ref, headers['authorization'], 'download', params.bucket, filePath, versionId);
            if (!permittedVersion) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object version not found' });
            const versionInfo = await getVersionInfo(ref, params.bucket, filePath, versionId);
            if (!versionInfo) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object version not found' });
            return versionInfo;
        }
        
        const permitted = await StorageRLS.authorizeAction(ref, headers['authorization'], 'download', params.bucket, filePath);
        if (!permitted.permitted) return status(404, { statusCode: "404", error: 'Not Found', message: permitted.error || 'Object not found' });

        const info = await StorageRLS.getObjectInfo(ref, params.bucket, filePath, headers['authorization']);
        if (!info) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found' });

        return info;
    })

    // HEAD /object/:bucket/* — Check if an object exists
    .head('/object/:bucket/*', {
        detail: { tags: ["storage"], summary: "Check if object exists" },
    }, async ({ params, headers }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];

        if (ref === 'test_mock') {
            const obj = mockObjects?.get(params.bucket + '/' + filePath);
            if (!obj) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found' });
            return status(200, '');
        }

        const bucketId = params.bucket;
        const bucket = await StorageRLS.getLogicalBucket(ref, bucketId, undefined, true);
        if (!bucket) return status(404, { statusCode: "404", error: 'Not Found', message: 'Bucket not found' });

        const auth = headers['authorization'];
        if (!bucket.public) {
            const permitted = await StorageRLS.authorizeAction(ref, auth, 'download', bucketId, filePath);
            if (!permitted.permitted) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found' });
        }

        const s3Response = await StorageService.getDownloadResponse(ref, bucketId, filePath);
        if (!s3Response || !s3Response.ok) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found' });
        
        return status(200, '');
    })

    // GET /object/:bucket/* — Download file (authenticated, generic path)
    // SDK calls: GET /object/{bucketId}/{filePath}
    .get('/object/:bucket/*', {
        detail: { tags: ["storage"], summary: "Download file" },
    }, async ({ params, headers, set, query }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        const auth = headers['authorization'];
        const versionId = typeof query.versionId === 'string' ? query.versionId : undefined;
        if (versionId) {
            const permittedVersion = await StorageRLS.authorizeObjectVersion(ref, auth, 'download', params.bucket, filePath, versionId);
            if (!permittedVersion) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object version not found' });
            try {
                const versionResponse = await serveVersionDownload(
                    ref, params.bucket, filePath, versionId, query as Record<string, unknown>,
                    set as { headers: Record<string, string> }, 'private, max-age=3600',
                );
                if (!versionResponse) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object version not found' });
                return versionResponse;
            } catch {
                return status(500, { statusCode: "500", error: 'Internal', message: 'Download failed' });
            }
        }

        const permitted = await StorageRLS.authorizeAction(ref, auth, 'download', params.bucket, filePath);
        if (!permitted.permitted) return status(permitted.error === 'Object not found' ? 404 : 403, { statusCode: permitted.error === 'Object not found' ? '404' : '403', error: permitted.error === 'Object not found' ? 'Not Found' : 'Forbidden', message: permitted.error || 'Access Denied.' });

        const quarantine = await storagePostprocessService.isObjectQuarantined(ref, params.bucket, filePath);
        if (quarantine.quarantined) {
            return status(423, { statusCode: "423", error: 'Locked', message: quarantine.reason || 'Object is quarantined' });
        }

        if (hasTransformQuery(query as Record<string, unknown>)) {
            return proxyToImageTransform(ref, params.bucket, filePath, query, set as { headers: Record<string, string> }, false, headers.accept);
        }

        try {
            if (!(query as Record<string, string | undefined>).download) {
                const sidecar = await storagePostprocessService.resolveReadySidecar(ref, params.bucket, filePath, headers.accept);
                if (sidecar) {
                    const sidecarRes = await StorageService.getDownloadResponse(ref, sidecar.sidecarBucket, sidecar.sidecarPath);
                    if (sidecarRes?.body) {
                        set.headers['Content-Type'] = sidecar.contentType;
                        set.headers['Vary'] = 'Accept';
                        set.headers['X-SupaCloud-Sidecar'] = 'hit';
                        set.headers['Cache-Control'] = 'private, max-age=3600';
                        return new Response(sidecarRes.body);
                    }
                }
            }
            const res = await StorageService.getDownloadResponse(ref, params.bucket, filePath);
            if (!res) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found internally' });

            const info = await StorageRLS.getObjectInfo(ref, params.bucket, filePath, undefined, true);
            set.headers['Content-Type'] = resolveDownloadContentType(res, info);
            const contentEncoding = resolveContentEncoding(info);
            if (contentEncoding) set.headers['Content-Encoding'] = contentEncoding;
            set.headers['Cache-Control'] = 'private, max-age=3600';
            const contentLength = res.headers?.get('Content-Length');
            if (contentLength) set.headers['Content-Length'] = contentLength;
            const etag = res.headers?.get('ETag') || (info?.id ? `"${info.id}"` : undefined);
            if (etag) set.headers['ETag'] = etag;
            const lastModified = res.headers?.get('Last-Modified') || info?.updated_at || info?.created_at;
            if (lastModified) set.headers['Last-Modified'] = new Date(lastModified as string | number).toUTCString();
            setDownloadDisposition(query as Record<string, string | undefined>, filePath, set as { headers: Record<string, string> });
            if (!res.body) return new Response(null, { status: 502 });
            return new Response(res.body);
        } catch (err: unknown) {
            return status(500, { statusCode: "500", error: 'Internal', message: 'Download failed' });
        }
    })

    // ════════════════════════════════════════════════════════
    // SIGNED URL — POST /object/sign/:bucket/*
    // supabase.storage.from('bucket').createSignedUrl('path', expiresIn)
    // SDK calls: POST /object/sign/{bucketId}/{filePath} with body { expiresIn }
    // ════════════════════════════════════════════════════════

    .post('/object/sign/:bucket/*', {
        body: t.Optional(t.Object({
            url: t.Optional(t.String()),
            path: t.Optional(t.String()),
            expiresIn: t.Optional(t.Number()),
            transform: t.Optional(t.Any()),
            versionId: t.Optional(t.String())
        })),
        detail: { tags: ["storage"], summary: "Create a signed URL" },
    }, async ({ params, headers, body, request }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const payload = body || {};
        const filePath = params['*'] || String(payload.url || payload.path || '').replace(/^\//, '');
        const expiresIn = Number(payload.expiresIn) || 3600;

        if (!filePath) {
            return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });
        }

        // Check object exists via RLS
        const auth = headers['authorization'];
        const versionId = typeof payload.versionId === 'string' ? payload.versionId : undefined;
        const permitted = versionId
            ? { permitted: await StorageRLS.authorizeObjectVersion(ref, auth, 'download', params.bucket, filePath, versionId) }
            : await StorageRLS.authorizeAction(ref, auth, 'download', params.bucket, filePath);
        if (!permitted.permitted) return status(400, { statusCode: "400", error: 'Not Found', message: permitted.error || 'Object not found' });

        const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
        const token = await generateSignedToken(ref, params.bucket, filePath, expiresAt, versionId);

        const transform = payload.transform;
        const signPrefix = transform ? `/render/image/sign` : `/object/sign`;

        return {
            signedURL: buildSignedPath(`${signPrefix}/${params.bucket}/${filePath}`, expiresAt, token, transform, undefined, versionId),
        };
    })

    // POST /object/sign/:bucket — Batch signed URLs (no wildcard path)
    // supabase.storage.from('bucket').createSignedUrls(['path1', 'path2'], expiresIn)
    .post('/object/sign/:bucket', {
        body: t.Object({
            paths: t.Optional(t.Array(t.String())),
            url: t.Optional(t.String()),
            path: t.Optional(t.String()),
            expiresIn: t.Optional(t.Number()),
            transform: t.Optional(t.Record(t.String(), t.Unknown())),
            download: t.Optional(t.Union([t.String(), t.Boolean()])),
        }),
        detail: { tags: ["storage"], summary: "Create batch signed URLs" },
    }, async ({ params, headers, body, request }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        
        // If body has paths array, it's a batch request
        if (body.paths && Array.isArray(body.paths)) {
            const paths = body.paths;
            const expiresIn = Number(body.expiresIn) || 3600;

            return mapWithConcurrency(paths, STORAGE_BATCH_CONCURRENCY, async (filePath: string) => {
                const cleanPath = filePath.replace(/^\//, '');
                
                const auth = headers['authorization'] || '';
                const objectExists = await StorageRLS.objectExists(ref, params.bucket, cleanPath, auth);
                if (!objectExists) {
                    return { error: 'Either the object does not exist or you do not have access to it', path: filePath, signedURL: null };
                }

                const permittedCheck = await StorageRLS.authorizeAction(ref, auth, 'download', params.bucket, cleanPath);
                if (!permittedCheck.permitted) {
                    return { error: 'Either the object does not exist or you do not have access to it', path: filePath, signedURL: null };
                }

                const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
                const token = await generateSignedToken(ref, params.bucket, cleanPath, expiresAt);
                const signPrefix = body.transform ? '/render/image/sign' : '/object/sign';
                return {
                    error: null,
                    path: filePath,
                    signedURL: buildSignedPath(`${signPrefix}/${params.bucket}/${cleanPath}`, expiresAt, token, body.transform),
                };
            });
        }
        
        // Single sign with path in body
        const filePath = String(body.url || body.path || '').replace(/^\//, '');
        const expiresIn = Number(body.expiresIn) || 3600;

        if (!filePath) {
            return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });
        }

        const auth = headers['authorization'] || '';
        const objectExists = await StorageRLS.objectExists(ref, params.bucket, filePath, auth);
        if (!objectExists) {
            return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found' });
        }

        const permittedCheck = await StorageRLS.authorizeAction(ref, auth, 'download', params.bucket, filePath);
        if (!permittedCheck.permitted) {
            return status(403, { statusCode: "403", error: 'Forbidden', message: 'You do not have permission to access this resource.' });
        }

        const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
        const token = await generateSignedToken(ref, params.bucket, filePath, expiresAt);
        
        const origin = getRequestOrigin(request as unknown as Request);
        const downloadOption = typeof body.download !== 'undefined' ? body.download : undefined;
        return {
            signedURL: origin + buildSignedPath(`/object/sign/${params.bucket}/${filePath}`, expiresAt, token, body.transform, downloadOption),
        };
    })

    // ════════════════════════════════════════════════════════
    // SIGNED UPLOAD URL — POST /object/upload/sign/:bucket/*
    // supabase.storage.from('bucket').createSignedUploadUrl('path')
    // ════════════════════════════════════════════════════════

    .post('/object/upload/sign/:bucket/*', {
        detail: { tags: ["storage"], summary: "Create signed upload URL" },
    }, async ({ params, headers, request }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        const upsert = headers['x-upsert'] === 'true';
        
        const bucket = await StorageRLS.getLogicalBucket(ref, params.bucket, undefined, true);
        if (!bucket) return status(404, { statusCode: "404", error: 'Not Found', message: 'Bucket not found' });
        
        const auth = headers['authorization'] || '';
        const action = upsert ? 'upload' : 'upload';
        const permittedCheck = await StorageRLS.authorizeAction(ref, auth, action, params.bucket, filePath, {}, true);
        if (!permittedCheck.permitted) {
            return status(403, { statusCode: "403", error: 'Forbidden', message: permittedCheck.error || 'You do not have permission to create signed upload URLs for this resource.' });
        }

        const token = crypto.randomUUID();
        const expiresAt = Math.floor(Date.now() / 1000) + 7200;
        await SignedStore.set(token, {
            ref,
            bucket: params.bucket,
            objectName: filePath,
            upsert,
            expiresAt,
            auth_token: auth || ''
        });

        return {
            // storage-js prepends the storage base URL client-side, so this must stay relative.
            url: `/object/upload/sign/${params.bucket}/${filePath}?token=${token}`,
        };
    })

    // PUT /object/upload/sign/:bucket/* — Upload using signed URL
    .put('/object/upload/sign/:bucket/*', { parse: 'none', detail: { tags: ["storage"], summary: "Upload using signed URL" } },
    async ({ params, headers, request, query }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        const token = query.token as string;
        if (!token) {
            return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Missing signed URL token' });
        }

        const signedUpload = await SignedStore.get(token);
        if (!signedUploadMatches(signedUpload, ref, params.bucket, filePath)) {
            return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Invalid or expired signed URL' });
        }
        if (signedUpload.expiresAt < Math.floor(Date.now() / 1000)) {
            await SignedStore.delete(token);
            return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Invalid or expired signed URL' });
        }

        try {
            const { fileData, fileMimeType, size, customMetadata } = await readUploadBody(request, headers['content-type'], headers["content-length"], STORAGE_UPLOAD_MAX_BYTES);

            // Bypass external headers — token already validates authorization
            const headerMetadata = getUploadMetadata(headers as Record<string, string | undefined>);
            const userMetadata: Record<string, unknown> = { ...headerMetadata, ...(customMetadata || {}) };
            const contentEncoding = headers['content-encoding']?.trim() || (customMetadata?.contentEncoding as string | undefined);
            if (contentEncoding) userMetadata.contentEncoding = contentEncoding;
            let cc = headers['cache-control'] || (userMetadata.cacheControl as string) || '3600';
            // Strip max-age= prefix if present — store raw seconds in metadata (official Supabase behavior)
            if (cc && cc.startsWith('max-age=')) cc = cc.replace('max-age=', '');
            const metadata = { mimetype: fileMimeType, size, cacheControl: cc, ...(contentEncoding ? { contentEncoding } : {}), userMetadata };

            const consumedUpload = await SignedStore.consume(token);
            if (!signedUploadMatches(consumedUpload, ref, params.bucket, filePath)) {
                return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Invalid or expired signed URL' });
            }
            
            const effectiveAuth = consumedUpload.auth_token !== undefined ? consumedUpload.auth_token : headers['authorization'];
            
            // 1. Transactional RLS + DB persist + S3 Write
            const finalPermit = await StorageRLS.authorizeAction(
                ref, effectiveAuth, 'upload', params.bucket, filePath, metadata, false, consumedUpload.upsert, undefined, undefined,
                async () => {
                    const success = await StorageService.uploadFile(ref, params.bucket, filePath, fileData, fileMimeType);
                    if (!success) throw new Error('PHYSICAL_UPLOAD_FAILED');
                },
                consumedUpload.upsert ? undefined : async () => {
                    await StorageService.deleteFile(ref, params.bucket, filePath);
                }
            );

            if (!finalPermit.permitted) {
                return status(finalPermit.error === 'The resource already exists' ? 409 : 403, { 
                    statusCode: finalPermit.error === 'The resource already exists' ? '409' : '403', 
                    error: finalPermit.error === 'The resource already exists' ? 'Conflict' : 'Forbidden', 
                    message: finalPermit.error || 'Access Denied.' 
                });
            }

            return {
                Key: `${params.bucket}/${filePath}`,
            };
        } catch (err: unknown) {
            return status(500, { statusCode: "500", error: 'Internal', message: err instanceof Error ? err.message : String(err) });
        }
    })

    // GET /object/sign/:bucket/* — Serve signed file (validates token)
    .get('/object/sign/:bucket/*', {
        detail: { tags: ["storage"], summary: "Download signed file" },
    }, async ({ params, headers, query, set }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        const token = query.token as string;
        const expiresAt = query.expiresAt ? Number(query.expiresAt) : undefined;
        const versionId = typeof query.versionId === 'string' ? query.versionId : undefined;

        if (!token) {
            return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Missing signed URL token' });
        }

        if (!await verifySignedToken(ref, params.bucket, filePath, token, expiresAt, versionId)) {
            return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Invalid or expired signed URL' });
        }

        if (versionId) {
            try {
                const versionResponse = await serveVersionDownload(
                    ref, params.bucket, filePath, versionId, query as Record<string, unknown>,
                    set as { headers: Record<string, string> }, 'private, no-store',
                );
                if (!versionResponse) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object version not found' });
                return versionResponse;
            } catch {
                return status(500, { statusCode: "500", error: 'Internal', message: 'Download failed' });
            }
        }

        // Transform support for signed URLs
        if (hasTransformQuery(query as Record<string, unknown>)) {
            return proxyToImageTransform(ref, params.bucket, filePath, query, set as { headers: Record<string, string> }, false, headers.accept);
        }

        try {
            const res = await StorageService.getDownloadResponse(ref, params.bucket, filePath);
            if (!res) return status(404, { statusCode: "404", error: 'Not Found', message: 'Object not found internally' });

            const info = await StorageRLS.getObjectInfo(ref, params.bucket, filePath, undefined, true);
            set.headers['Content-Type'] = resolveDownloadContentType(res, info);
            const contentEncoding = resolveContentEncoding(info);
            if (contentEncoding) set.headers['Content-Encoding'] = contentEncoding;
            set.headers['Cache-Control'] = 'private, no-store';
            setDownloadDisposition(query as Record<string, string | undefined>, filePath, set as { headers: Record<string, string> });
            if (!res.body) return new Response(null, { status: 502 });
            return new Response(res.body);
        } catch (err: unknown) {
            return status(500, { statusCode: "500", error: 'Internal', message: 'Download failed' });
        }
    })

    // GET /render/image/sign/:bucket/* — Serve signed transformed image
    .get('/render/image/sign/:bucket/*', {
        detail: { tags: ["storage"], summary: "Download signed transformed image" },
    }, async ({ params, headers, query, set }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        const token = query.token as string;
        const expiresAt = query.expiresAt ? Number(query.expiresAt) : undefined;

        if (!token) {
            return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Missing signed URL token' });
        }

        if (!await verifySignedToken(ref, params.bucket, filePath, token, expiresAt)) {
            return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Invalid or expired signed URL' });
        }

        return proxyToImageTransform(ref, params.bucket, filePath, query, set as { headers: Record<string, string> }, false, headers.accept);
    })

    // GET /render/image/authenticated/:bucket/* — Download authenticated transformed file
    .get('/render/image/authenticated/:bucket/*', {
        detail: { tags: ["storage"], summary: "Download authenticated transformed image" },
    }, async ({ params, headers, query, set, request }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing file path' });

        // Tenant apps may write objects straight to the bucket (e.g. direct S3) and
        // therefore have no storage.objects row for object RLS. The project service
        // role or an admin may still transform them; everyone else keeps object RLS.
        const privilegedFailure = await requireProjectOrAdminAuth(request, ref);
        let projectServiceRole = false;
        if (privilegedFailure) {
            // Storage URLs have no /projects/:ref segment for management auth.
            // Verify against the resolved tenant, preserving bearer precedence.
            const token = headers.authorization ?? headers.apikey;
            if (ref && token) {
                try {
                    const claims = await StorageRLS.verifyToken(ref, token) as {
                        role?: string;
                        __allow_service_role?: boolean;
                    };
                    projectServiceRole = claims.role === 'service_role' && claims.__allow_service_role === true;
                } catch {
                    // Invalid or foreign credentials must still pass object RLS.
                }
            }
        }
        if (privilegedFailure && !projectServiceRole) {
            const permitted = await StorageRLS.authorizeAction(ref, headers['authorization'], 'download', params.bucket, filePath);
            if (!permitted.permitted) return status(403, { statusCode: "403", error: 'Forbidden', message: permitted.error || 'Access Denied.' });
        }

        return proxyToImageTransform(ref, params.bucket, filePath, query, set as { headers: Record<string, string> }, false, headers.accept);
    })

    // ════════════════════════════════════════════════════════
    // OBJECT LIST — POST /object/list/:bucket
    // supabase.storage.from('bucket').list('folder', { limit, offset, sortBy })
    // ════════════════════════════════════════════════════════

    .post('/object/list/:bucket', {
        body: t.Optional(t.Object({
            prefix: t.Optional(t.String()),
            limit: t.Optional(t.Number()),
            offset: t.Optional(t.Number()),
            search: t.Optional(t.String()),
            noncurrentVersions: t.Optional(t.String()),
            deleteMarkers: t.Optional(t.String()),
            sortBy: t.Optional(t.Object({
                column: t.Optional(t.String()),
                order: t.Optional(t.String())
            }))
        })),
        detail: { tags: ["storage"], summary: "List objects in bucket" },
    }, async ({ params, headers, body }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const auth = headers['authorization'];

        const prefix = body?.prefix || '';
        const limit = normalizeListInteger(body?.limit, 100, 1, 1000);
        const offset = normalizeListInteger(body?.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        const search = body?.search || '';

        // Fetch securely from RLS DB
        let files: Awaited<ReturnType<typeof StorageRLS.listObjects>>;
        try {
            files = await StorageRLS.listObjects(ref, auth, params.bucket, prefix, limit, offset, body?.sortBy, search);
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : 'Access Denied';
            if (message === 'PROJECT_NOT_FOUND') return status(404, { statusCode: "404", error: 'Not Found', message: 'Tenant Project Not Found' });
            if (message === 'BUCKET_NOT_FOUND') return status(400, { statusCode: "400", error: 'Bucket not found', message: 'The bucket does not exist' });
            if (message === 'Access Denied') return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Invalid token' });
            return status(403, { statusCode: "403", error: 'Forbidden', message });
        }

        const versionMode = ['include', 'only'].includes(String(body?.noncurrentVersions || '')) ? String(body?.noncurrentVersions) : 'exclude';
        const markerMode = ['include', 'only'].includes(String(body?.deleteMarkers || '')) ? String(body?.deleteMarkers) : 'exclude';
        const includeCurrent = versionMode !== 'only' && markerMode !== 'only';
        const includeNoncurrent = versionMode === 'include' || versionMode === 'only';
        const includeMarkers = markerMode === 'include' || markerMode === 'only';
        const visibleFiles = includeNoncurrent || includeMarkers
            ? await StorageRLS.listObjectVersions(ref, auth, params.bucket, {
                prefix, limit, offset, search, sortBy: body?.sortBy,
                includeCurrent, includeNoncurrent, includeMarkers,
            })
            : files;
        return visibleFiles.slice(0, limit).map(f => {
            const cleanName = prefix ? f.name.slice(prefix.length).replace(/^\/+/, '') : f.name;
            const size = normalizeStorageObjectSize(f.size ?? f.metadata?.size);
            const versioned = f as typeof f & { version?: string; archived_at?: string; is_delete_marker?: boolean; is_versioned?: boolean };
            return {
                name: cleanName || f.name,
                id: f.id,
                updated_at: f.updated_at,
                created_at: f.created_at,
                last_accessed_at: f.last_accessed_at,
                version: versioned.version,
                archived_at: versioned.archived_at,
                is_delete_marker: versioned.is_delete_marker === true,
                is_versioned: versioned.is_versioned === true,
                metadata: f.metadata ? {
                    ...f.metadata,
                    size,
                    mimetype: f.metadata.mimetype || 'application/octet-stream',
                    cacheControl: f.metadata.cacheControl || f.metadata.cache_control,
                    eTag: f.metadata.eTag || f.metadata.etag || `"${f.id}"`,
                    lastModified: f.updated_at,
                    contentLength: size,
                    httpStatusCode: 200
                } : null
            };
        });
    })

    // ════════════════════════════════════════════════════════
    // OBJECT LIST V2 — POST /object/list-v2/:bucket
    // ════════════════════════════════════════════════════════

    .post('/object/list-v2/:bucket', {
        body: t.Optional(t.Object({
            prefix: t.Optional(t.String()),
            limit: t.Optional(t.Number()),
            offset: t.Optional(t.Number()),
            cursor: t.Optional(t.String()),
            with_delimiter: t.Optional(t.Boolean()),
            search: t.Optional(t.String()),
            noncurrentVersions: t.Optional(t.String()),
            deleteMarkers: t.Optional(t.String()),
            sortBy: t.Optional(t.Object({
                column: t.Optional(t.String()),
                order: t.Optional(t.String())
            }))
        })),
        detail: { tags: ["storage"], summary: "List objects in bucket (v2)" },
    }, async ({ params, headers, body }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const auth = headers['authorization'];

        const prefix = body?.prefix || '';
        const limit = normalizeListInteger(body?.limit, 1000, 1, 1000);
        const search = body?.search || '';
        let offset = normalizeListInteger(body?.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        
        // Decode cursor if provided overrides offset mapping
        if (body?.cursor) {
            try {
                // simple base64 ascii integer decoding emulation
                const decoded = Buffer.from(body.cursor, 'base64').toString('ascii');
                if (!isNaN(Number(decoded))) {
                    offset = normalizeListInteger(decoded, offset, 0, Number.MAX_SAFE_INTEGER);
                }
            } catch (e) {}
        }
        
        const with_delimiter = body?.with_delimiter ?? false;

        // Fetch securely from RLS DB (ask for limit + 1 to test hasNext)
        let files: Awaited<ReturnType<typeof StorageRLS.listObjects>>;
        try {
            files = await StorageRLS.listObjects(ref, auth, params.bucket, prefix, limit + 1, offset, body?.sortBy, search, with_delimiter);
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : 'Access Denied';
            if (message === 'PROJECT_NOT_FOUND') return status(404, { statusCode: "404", error: 'Not Found', message: 'Tenant Project Not Found' });
            if (message === 'BUCKET_NOT_FOUND') return status(400, { statusCode: "400", error: 'Bucket not found', message: 'The bucket does not exist' });
            if (message === 'Access Denied') return status(401, { statusCode: "401", error: 'Unauthorized', message: 'Invalid token' });
            return status(403, { statusCode: "403", error: 'Forbidden', message });
        }

        const versionMode = ['include', 'only'].includes(String(body?.noncurrentVersions || '')) ? String(body?.noncurrentVersions) : 'exclude';
        const markerMode = ['include', 'only'].includes(String(body?.deleteMarkers || '')) ? String(body?.deleteMarkers) : 'exclude';
        const includeCurrent = versionMode !== 'only' && markerMode !== 'only';
        const includeNoncurrent = versionMode === 'include' || versionMode === 'only';
        const includeMarkers = markerMode === 'include' || markerMode === 'only';
        if (includeNoncurrent || includeMarkers) {
            files = await StorageRLS.listObjectVersions(ref, auth, params.bucket, {
                prefix, limit: limit + 1, offset, search, sortBy: body?.sortBy,
                includeCurrent, includeNoncurrent, includeMarkers,
            });
        }
        const objects = [];
        const folders = [];
        
        const hasNext = files.length > limit;
        if (hasNext) files.pop(); // Remove the +1 lookahead

        for (const f of files) {
            const cleanName = prefix ? f.name.slice(prefix.length).replace(/^\/+/, '') : f.name;
            if (f.isFolder) {
                folders.push({ name: cleanName || f.name, key: f.name });
            } else {
                const size = normalizeStorageObjectSize(f.size ?? f.metadata?.size);
                objects.push({
                    name: cleanName || f.name,
                    key: f.name,
                    id: f.id,
                    updated_at: f.updated_at || new Date().toISOString(),
                    created_at: f.created_at || f.updated_at || new Date().toISOString(),
                    last_accessed_at: f.last_accessed_at || f.updated_at || new Date().toISOString(),
                    version: f.version,
                    archived_at: f.archived_at,
                    is_delete_marker: f.is_delete_marker === true,
                    is_versioned: f.is_versioned === true,
                    metadata: f.metadata ? {
                        ...f.metadata,
                        size,
                        mimetype: f.metadata.mimetype || 'application/octet-stream',
                        cacheControl: f.metadata.cacheControl || f.metadata.cache_control,
                        eTag: f.metadata.eTag || f.metadata.etag || `"${f.id}"`,
                        lastModified: f.updated_at,
                        contentLength: size,
                        httpStatusCode: 200
                    } : null,
                });
            }
        }

        const nextCursor = hasNext ? Buffer.from(String(offset + limit)).toString('base64') : null;

        return { nextCursor, objects, folders, hasNext };
    })

    // ════════════════════════════════════════════════════════
    // OBJECT DELETE — DELETE /object/:bucket (batch delete)
    // supabase.storage.from('bucket').remove(['path1', 'path2'])
    // ════════════════════════════════════════════════════════

    .delete('/object/:bucket', {
        body: t.Optional(t.Object({
            prefixes: t.Optional(t.Array(t.Union([
                t.String(),
                t.Object({ path: t.String(), versionId: t.String() })
            ])))
        })),
        detail: { tags: ["storage"], summary: "Batch delete objects" },
    }, async ({ params, headers, body }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const entries = (body?.prefixes || []) as Array<string | { path: string; versionId: string }>;
        const auth = headers['authorization'];

        const results = await mapWithConcurrency(
            entries,
            STORAGE_BATCH_CONCURRENCY,
            async (entry: string | { path: string; versionId: string }) => {
                const p = typeof entry === 'string' ? entry : entry.path;
                // Get info for the deleted object response natively matching FileObject (respect RLS)
                // We MUST get info before deletion because getting info after deletion will return null
                try {
                    if (typeof entry !== 'string') {
                        const current = await StorageRLS.getObjectInfo(ref, params.bucket, p, auth, false);
                        if (!current || String(current.version || '') !== entry.versionId) {
                            const permittedVersion = await StorageRLS.authorizeObjectVersion(
                                ref, auth, 'delete', params.bucket, p, entry.versionId,
                            );
                            if (!permittedVersion) throw new Error('Object version not found (may require delete permission)');
                            const version = await getObjectVersion(ref, params.bucket, p, entry.versionId);
                            if (!version) throw new Error('Object version not found');
                            const deleted = await deleteExactVersion(ref, params.bucket, p, entry.versionId);
                            if (!deleted) throw new Error('Failed to delete object version');
                            return {
                                status: 'fulfilled' as const,
                                value: {
                                    name: p,
                                    bucket_id: params.bucket,
                                    id: version.id,
                                    version: entry.versionId,
                                    is_delete_marker: version.is_delete_marker,
                                },
                            };
                        }
                    }

                    const info = await StorageRLS.getObjectInfo(ref, params.bucket, p, auth, false);
                    if (!info) throw new Error('Object not found (may require select permission)');

                    // Transactional RLS delete + S3 Delete
                    const finalPermit = await StorageRLS.authorizeAction(
                        ref, auth, 'delete', params.bucket, p, {}, false, true, undefined, undefined,
                        async () => {
                            const physSuccess = await StorageService.deleteFile(ref, params.bucket, p);
                            if (!physSuccess) throw new Error('PHYSICAL_UPLOAD_FAILED');
                        }
                    );

                    if (!finalPermit.permitted) throw new Error(finalPermit.error || 'Logical delete failed');

                    return { status: 'fulfilled' as const, value: info || { name: p, bucket_id: params.bucket } };
                } catch (reason) {
                    return { status: 'rejected' as const, reason };
                }
            }
        );

        const successfulDeletes: Record<string, unknown>[] = [];
        const failedDeletes: string[] = [];

        for (let i = 0; i < results.length; i++) {
            const r = results[i];
            if (r.status === 'fulfilled' && r.value) {
                successfulDeletes.push(r.value);
            } else {
                const entry = entries[i];
                failedDeletes.push(typeof entry === 'string' ? entry : entry.path);
            }
        }

        if (failedDeletes.length > 0) {
            return status(400, { statusCode: "400", error: 'Bad Request', message: 'Failed to delete some objects', failed: failedDeletes });
        }

        return successfulDeletes;
    })

    // ════════════════════════════════════════════════════════
    // OBJECT MOVE / COPY
    // ════════════════════════════════════════════════════════

    .post('/object/move', {
        body: t.Object({
            bucketId: t.Optional(t.String()),
            sourceKey: t.Optional(t.String()),
            destinationBucketId: t.Optional(t.String()),
            destinationBucket: t.Optional(t.String()),
            destinationKey: t.Optional(t.String())
        }),
        detail: { tags: ["storage"], summary: "Move an object" },
    }, async ({ headers, body }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];

        const srcBucket = String(body.bucketId || '');
        const srcKey = String(body.sourceKey || '');
        const destBucket = String(body.destinationBucket || body.destinationBucketId || srcBucket);
        const destKey = String(body.destinationKey || '');

        if (!srcBucket || !srcKey || !destKey) {
            return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing source or destination' });
        }

        try {
            // Check RLS Move and perform transactionally
            const finalPermit = await StorageRLS.authorizeAction(ref, auth, 'move', srcBucket, srcKey, {}, false, true, destBucket, destKey,
                async () => {
                    const copied = await StorageService.copyFile(ref, srcBucket, srcKey, destBucket, destKey);
                    if (!copied) throw new Error('PHYSICAL_UPLOAD_FAILED');
                },
                async () => {
                    await StorageService.deleteFile(ref, destBucket, destKey);
                }
            );

            if (!finalPermit.permitted) {
                return status(finalPermit.error === 'Object not found' || finalPermit.error === 'Bucket not found' ? 404 : 403, { 
                    statusCode: finalPermit.error === 'Object not found' || finalPermit.error === 'Bucket not found' ? '404' : '403', 
                    error: finalPermit.error === 'Object not found' ? 'Not Found' : 'Forbidden', 
                    message: finalPermit.error || 'Access Denied' 
                });
            }

            const deleted = await StorageService.deleteFile(ref, srcBucket, srcKey);
            if (!deleted) {
                logger.error(`CRITICAL: Orphaned physical file abandoned at ${srcBucket}/${srcKey}`);
            }

            return { message: `Successfully moved` };
        } catch (err: unknown) {
            return status(500, { statusCode: "500", error: 'Internal', message: err instanceof Error ? err.message : String(err) });
        }
    })

    .post('/object/copy', {
        body: t.Object({
            bucketId: t.Optional(t.String()),
            sourceKey: t.Optional(t.String()),
            destinationBucketId: t.Optional(t.String()),
            destinationBucket: t.Optional(t.String()),
            destinationKey: t.Optional(t.String())

        }),
        detail: { tags: ["storage"], summary: "Copy an object" },
    }, async ({ headers, body }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        if (!ref) return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing tenant reference' });
        const auth = headers['authorization'];

        const srcBucket = String(body.bucketId || '');
        const srcKey = String(body.sourceKey || '');
        const destBucket = String(body.destinationBucket || body.destinationBucketId || srcBucket);
        const destKey = String(body.destinationKey || '');

        if (!srcBucket || !srcKey || !destKey) {
            return status(400, { statusCode: "400", error: 'Bad Request', message: 'Missing source or destination' });
        }

        try {
            const capacityBudget = await loadTenantCapacityBudget(ref);
            if (capacityBudget) {
                const source = await StorageRLS.getObjectInfo(ref, srcBucket, srcKey, auth, true);
                const capacity = await storageCapacityRejection({
                    ref, bucket: destBucket, objectName: destKey, additionalBytes: normalizeStorageObjectSize(source?.size),
                });
                if (capacity) return status(capacity.status, capacity.body);
            }

            // Check RLS Download on source
            const permittedSrc = await StorageRLS.authorizeAction(ref, auth, 'download', srcBucket, srcKey);
            if (!permittedSrc.permitted) return status(403, { statusCode: "403", error: 'Forbidden', message: permittedSrc.error || 'Access Denied' });

            // Write and finalize immediately via physicalAction inside Upload context
            const finalPermitted = await StorageRLS.authorizeAction(ref, auth, 'upload', destBucket, destKey, {}, false, true, undefined, undefined,
                async () => {
                    const copied = await StorageService.copyFile(ref, srcBucket, srcKey, destBucket, destKey);
                    if (!copied) throw new Error('PHYSICAL_UPLOAD_FAILED');
                }
            );

            if (!finalPermitted.permitted) {
                return status(finalPermitted.error === 'Bucket not found' ? 404 : 403, { 
                    statusCode: finalPermitted.error === 'Bucket not found' ? '404' : '403', 
                    error: finalPermitted.error === 'Bucket not found' ? 'Not Found' : 'Forbidden', 
                    message: finalPermitted.error || 'Access Denied' 
                });
            }

            return { Key: `${destBucket}/${destKey}` };
        } catch (err: unknown) {
            return status(500, { statusCode: "500", error: 'Internal', message: err instanceof Error ? err.message : String(err) });
        }
    })

    // ════════════════════════════════════════════════════════
    // IMAGE TRANSFORM — GET /render/image/public/:bucket/*
    // supabase.storage.from('bucket').download('path', { transform: { width, height } })
    // ════════════════════════════════════════════════════════

    .get('/render/image/public/:bucket/*', {
        detail: { tags: ["storage"], summary: "Transform public image" },
    }, async ({ params, headers, query, set }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const filePath = params['*'];
        if (!filePath) return status(400, { message: 'Missing file path' });

        const bucket = await StorageRLS.getLogicalBucket(ref, params.bucket, undefined, true);
        if (!bucket || !bucket.public) return status(400, { message: 'Bucket is not public' });

        return proxyToImageTransform(ref, params.bucket, filePath, query, set as { headers: Record<string, string> }, true, headers.accept);
    })

    // ════════════════════════════════════════════════════════
    // TUS RESUMABLE UPLOAD (v1.0.0)
    // supabase.storage.from('bucket').upload(path, file) — triggers TUS for >6MB
    // ════════════════════════════════════════════════════════

    // OPTIONS /upload/resumable — TUS capabilities discovery
    .options('/upload/resumable', {
        detail: { tags: ["storage"], summary: "TUS capabilities discovery" },
    }, ({ set }) => {
        set.headers['Tus-Resumable'] = '1.0.0';
        set.headers['Tus-Version'] = '1.0.0';
        set.headers['Tus-Extension'] = 'creation,termination';
        set.headers['Tus-Max-Size'] = String(TUS_MAX_SIZE);
        return '';
    })

    // POST /upload/resumable — Create a new resumable upload
    .post('/upload/resumable', {
        detail: { tags: ["storage"], summary: "Create a resumable upload" },
    }, async ({ headers, set }) => {
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const uploadLength = Number(headers['upload-length'] || 0);

        // Reject zero-byte uploads (must have a positive Upload-Length)
        if (!Number.isSafeInteger(uploadLength) || uploadLength <= 0) {
            return status(400, { statusCode: "400", error: 'Bad Request', message: 'Upload-Length must be greater than 0' });
        }

        if (uploadLength > TUS_MAX_SIZE) {
            return status(413, { statusCode: "413", error: 'Payload too large', message: `TUS uploads are limited to ${TUS_MAX_SIZE / (1024 * 1024)}MB. Use standard upload for larger files.`, max_bytes: TUS_MAX_SIZE });
        }
        const metadataHeader = headers['upload-metadata'] || '';

        // Parse TUS metadata: key base64value,key2 base64value2
        const meta: Record<string, string> = {};
        for (const pair of metadataHeader.split(',')) {
            const [key, val] = pair.trim().split(' ');
            if (key && val) meta[key] = Buffer.from(val, 'base64').toString('utf-8');
        }

        const bucket = meta.bucketName || 'default';
        const objectName = meta.objectName || `upload-${Date.now()}`;
        const contentType = meta.contentType || 'application/octet-stream';

        // Validations natively skipping RLS check via undefined scope.
        const logicalBucket = await StorageRLS.getLogicalBucket(ref, bucket, undefined, true);
        if (!logicalBucket) return status(404, { statusCode: "404", error: 'Not Found', message: 'Bucket not found' });

        if (logicalBucket.file_size_limit && uploadLength > Number(logicalBucket.file_size_limit)) {
            return status(413, { statusCode: "413", error: 'Payload too large', message: 'The object exceeded the maximum allowed size', max_bytes: Number(logicalBucket.file_size_limit) });
        }
        const capacity = await storageCapacityRejection({ ref, bucket, objectName, additionalBytes: uploadLength });
        if (capacity) return status(capacity.status, capacity.body);

        const allowedMimes = logicalBucket.allowed_mime_types as string[] | null;
        if (allowedMimes && Array.isArray(allowedMimes) && allowedMimes.length > 0) {
            const uploadMime = contentType.split(';')[0]?.trim();
            if (!isMimeAllowed(allowedMimes, uploadMime)) {
                return status(415, { statusCode: "415", error: 'Unsupported Media Type', message: 'The object mime type is not allowed' });
            }
        }

        // TUS Authorization Gate (DryRun only — we don't materialize until complete)
        const auth = headers['authorization'];
        const owner = await tusOwner(ref, auth);
        if (!owner) return status(403, { statusCode: "403", error: "Forbidden", message: "Access Denied." });
        const upsert = headers['x-upsert']?.toLowerCase() !== "false";
        const metadata = { mimetype: contentType, size: uploadLength, cacheControl: meta.cacheControl, userMetadata: meta };
        const permitted = await StorageRLS.authorizeAction(ref, auth, 'upload', bucket, objectName, metadata, true, upsert);
        if (!permitted.permitted) {
            return status(permitted.error === 'Bucket not found' || permitted.error === 'Object not found' ? 404 : 403, { 
                statusCode: permitted.error === 'Bucket not found' || permitted.error === 'Object not found' ? '404' : '403', 
                error: permitted.error === 'Object not found' ? 'Not Found' : 'Forbidden', 
                message: permitted.error || 'Access Denied.' 
            });
        }

        const uploadId = `${ref}_${randomUUID()}`;

        // Store upload state
        await TusStore.set(uploadId, {
            ref,
            bucket,
            objectName,
            contentType,
            totalSize: uploadLength,
            offset: 0,
            state: "pending",
            createdAt: Date.now(),
            // Reuse the legacy credential column without retaining the bearer token in new sessions.
            auth_token: `${owner}:${upsert ? "upsert" : "insert"}`,
            meta: meta
        });

        set.headers['Tus-Resumable'] = '1.0.0';
        set.headers['Location'] = `/storage/v1/upload/resumable/${uploadId}`;
        set.status = 201;
        return '';
    })

    // HEAD /upload/resumable/:uploadId — Get current upload offset
    .head('/upload/resumable/:uploadId', {
        detail: { tags: ["storage"], summary: "Get TUS upload offset" },
    }, async ({ params, headers, set }) => {
        set.headers['Tus-Resumable'] = '1.0.0';
        set.headers['Cache-Control'] = 'no-store';
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const upload = await TusStore.get(params.uploadId);
        if (!upload) return status(404, { message: 'Upload not found' });
        if (!await authorizeTusSession(ref, upload, headers['authorization'])) return status(404, { message: 'Upload not found' });

        if (upload.state === 'writing' || upload.state === 'finalizing') {
            return status(423, { message: 'Upload is busy' });
        }
        // A legacy full offset only proves that the final chunk reached staging.
        if (upload.state === 'pending' && upload.offset >= upload.totalSize) {
            return status(410, { message: 'Upload completion could not be verified' });
        }
        set.headers['Upload-Offset'] = String(upload.offset);
        set.headers['Upload-Length'] = String(upload.totalSize);
        return '';
    })

    // PATCH /upload/resumable/:uploadId — Upload a chunk
    .patch('/upload/resumable/:uploadId', {
        detail: { tags: ["storage"], summary: "Upload a TUS chunk" },
    }, async ({ params, headers, request, set }) => {
        set.headers['Tus-Resumable'] = '1.0.0';
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const upload = await TusStore.get(params.uploadId);
        if (!upload) return status(404, { message: 'Upload not found' });
        const auth = headers['authorization'];
        const session = await authorizeTusSession(ref, upload, auth);
        if (!session) return status(404, { message: 'Upload not found' });
        if (upload.state === 'writing' || upload.state === 'finalizing') {
            return status(423, { message: 'Upload is busy' });
        }
        if (upload.state === 'complete') return status(409, { message: 'Upload already completed' });
        if (upload.offset >= upload.totalSize) return status(410, { message: 'Upload completion could not be verified' });
        if (upload.totalSize > TUS_MAX_SIZE) return status(413, { message: 'Upload exceeded the total size limit' });
        if (!request.body) return status(400, { message: 'Missing upload chunk body' });

        const chunkLength = parseContentLength(headers['content-length']);
        if (chunkLength !== null && chunkLength > TUS_MAX_CHUNK_SIZE) {
            return status(413, { statusCode: "413", error: 'Payload too large', message: `TUS chunks are limited to ${TUS_MAX_CHUNK_SIZE} bytes`, max_bytes: TUS_MAX_CHUNK_SIZE });
        }

        const clientOffset = Number(headers['upload-offset'] || 0);
        if (clientOffset !== upload.offset) {
            return status(409, { message: 'Offset mismatch' });
        }

        let chunk;
        try {
            chunk = await TusStore.appendChunk(params.uploadId, clientOffset, request.body, TUS_MAX_CHUNK_SIZE, chunkLength);
        } catch (error) {
            if (error instanceof TusChunkError) return status(error.status, { message: error.message });
            throw error;
        }
        if (!chunk) return status(409, { message: 'Upload state changed' });

        if (chunk.finalizing) {
            let writeStarted = false;
            try {
                const asm = await TusStore.assembleToStream(params.uploadId);
                const finalPermitted = await StorageRLS.authorizeAction(
                    upload.ref, 
                    auth,
                    'upload', 
                    upload.bucket, 
                    upload.objectName, 
                    { mimetype: upload.contentType, size: upload.totalSize, cacheControl: upload.meta?.cacheControl, ...(upload.meta?.contentEncoding ? { contentEncoding: upload.meta.contentEncoding } : {}) },
                    false, session.upsert, undefined, undefined,
                    async () => {
                        writeStarted = true;
                        const uploaded = await StorageService.uploadFile(upload.ref, upload.bucket, upload.objectName, asm.stream, upload.contentType);
                        if (!uploaded) throw new Error('PHYSICAL_UPLOAD_FAILED');
                    }
                );
                if (!finalPermitted.permitted) throw new Error(finalPermitted.error || 'Access Denied during finalization');

                await TusStore.complete(params.uploadId);
                await asm.cleanup();
                void storagePostprocessService.onObjectUploaded(upload.ref, {
                    bucket: upload.bucket,
                    objectPath: upload.objectName,
                    declaredMime: upload.contentType,
                    sizeBytes: upload.totalSize,
                });
            } catch (error) {
                // Once the object write starts, its outcome may be ambiguous. Never replay it automatically.
                logger.warn('[StorageCompat] TUS finalization failed', {
                    uploadId: params.uploadId,
                    writeStarted,
                    error: error instanceof Error ? error.message : String(error),
                });
                if (!writeStarted) await TusStore.reopen(params.uploadId);
                return status(500, { message: 'Failed to finalize upload', code: '500' });
            }
        }

        set.headers['Upload-Offset'] = String(chunk.offset);
        set.status = 204;
        return '';
    })

    // DELETE /upload/resumable/:uploadId — Abort a resumable upload
    .delete('/upload/resumable/:uploadId', {
        detail: { tags: ["storage"], summary: "Abort resumable upload" },
    }, async ({ params, headers, set }) => {
        set.headers['Tus-Resumable'] = '1.0.0';
        const ref = await getProjectRef(headers as Record<string, string | undefined>);
        const upload = await TusStore.get(params.uploadId);
        if (upload && !await authorizeTusSession(ref, upload, headers['authorization'])) return status(404, { message: 'Upload not found' });
        if (upload && !await TusStore.delete(params.uploadId)) return status(423, { message: 'Upload state changed or is busy' });
        set.status = 204;
        return '';
    })

    // ════════════════════════════════════════════════════════
    // Supabase Storage Vector API (service-role / secret-key only)
    // ════════════════════════════════════════════════════════
    .post('/vector/CreateVectorBucket', { detail: { tags: ["storage", "vector"], summary: "Create a vector bucket" } }, async ({ headers, body, set }) => {
        const input = body as Record<string, unknown>;
        const result = await runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.createBucket(ref, requiredVectorString(input, 'vectorBucketName')),
        );
        if (result === undefined) {
            set.status = 200;
            return '';
        }
        return result;
    })
    .post('/vector/DeleteVectorBucket', { detail: { tags: ["storage", "vector"], summary: "Delete a vector bucket" } }, async ({ headers, body, set }) => {
        const input = body as Record<string, unknown>;
        const result = await runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.deleteBucket(ref, requiredVectorString(input, 'vectorBucketName')),
        );
        if (result === undefined) {
            set.status = 200;
            return '';
        }
        return result;
    })
    .post('/vector/GetVectorBucket', { detail: { tags: ["storage", "vector"], summary: "Get a vector bucket" } }, async ({ headers, body }) => {
        const input = body as Record<string, unknown>;
        return runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.getBucket(ref, requiredVectorString(input, 'vectorBucketName')),
        );
    })
    .post('/vector/ListVectorBuckets', { detail: { tags: ["storage", "vector"], summary: "List vector buckets" } }, async ({ headers, body }) => {
        const input = body as Record<string, unknown>;
        return runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.listBuckets(ref, {
                maxResults: optionalVectorNumber(input, 'maxResults'),
                nextToken: optionalVectorString(input, 'nextToken'),
                prefix: optionalVectorString(input, 'prefix'),
            }),
        );
    })
    .post('/vector/CreateIndex', { detail: { tags: ["storage", "vector"], summary: "Create a vector index" } }, async ({ headers, body, set }) => {
        const input = body as Record<string, unknown>;
        const result = await runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.createIndex(ref, {
                vectorBucketName: requiredVectorString(input, 'vectorBucketName'),
                indexName: requiredVectorString(input, 'indexName'),
                dataType: requiredVectorString(input, 'dataType') as 'float32',
                dimension: requiredVectorNumber(input, 'dimension'),
                distanceMetric: requiredVectorString(input, 'distanceMetric') as 'cosine' | 'euclidean' | 'dotproduct',
                indexAlgorithm: optionalVectorAlgorithm(input),
                ivfflatLists: optionalVectorNumber(input, 'ivfflatLists'),
                metadataConfiguration: input.metadataConfiguration as { nonFilterableMetadataKeys: string[] } | undefined,
            }),
        );
        if (result === undefined) {
            set.status = 200;
            return '';
        }
        return result;
    })
    .post('/vector/DeleteIndex', { detail: { tags: ["storage", "vector"], summary: "Delete a vector index" } }, async ({ headers, body, set }) => {
        const input = body as Record<string, unknown>;
        const result = await runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.deleteIndex(
                ref,
                requiredVectorString(input, 'vectorBucketName'),
                requiredVectorString(input, 'indexName'),
            ),
        );
        if (result === undefined) {
            set.status = 200;
            return '';
        }
        return result;
    })
    .post('/vector/GetIndex', { detail: { tags: ["storage", "vector"], summary: "Get a vector index" } }, async ({ headers, body }) => {
        const input = body as Record<string, unknown>;
        return runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.getIndex(
                ref,
                requiredVectorString(input, 'vectorBucketName'),
                requiredVectorString(input, 'indexName'),
            ),
        );
    })
    .post('/vector/ListIndexes', { detail: { tags: ["storage", "vector"], summary: "List vector indexes" } }, async ({ headers, body }) => {
        const input = body as Record<string, unknown>;
        return runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.listIndexes(ref, {
                vectorBucketName: requiredVectorString(input, 'vectorBucketName'),
                maxResults: optionalVectorNumber(input, 'maxResults'),
                nextToken: optionalVectorString(input, 'nextToken'),
                prefix: optionalVectorString(input, 'prefix'),
            }),
        );
    })
    .post('/vector/PutVectors', { detail: { tags: ["storage", "vector"], summary: "Put vectors" } }, async ({ headers, body, set }) => {
        const input = body as Record<string, unknown>;
        const result = await runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.putVectors(ref, {
                vectorBucketName: requiredVectorString(input, 'vectorBucketName'),
                indexName: requiredVectorString(input, 'indexName'),
                vectors: input.vectors as Parameters<typeof StorageVectorService.putVectors>[1]['vectors'],
            }),
        );
        if (result === undefined) {
            set.status = 200;
            return '';
        }
        return result;
    })
    .post('/vector/DeleteVectors', { detail: { tags: ["storage", "vector"], summary: "Delete vectors" } }, async ({ headers, body, set }) => {
        const input = body as Record<string, unknown>;
        const result = await runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.deleteVectors(ref, {
                vectorBucketName: requiredVectorString(input, 'vectorBucketName'),
                indexName: requiredVectorString(input, 'indexName'),
                keys: input.keys as string[],
            }),
        );
        if (result === undefined) {
            set.status = 200;
            return '';
        }
        return result;
    })
    .post('/vector/GetVectors', { detail: { tags: ["storage", "vector"], summary: "Get vectors" } }, async ({ headers, body }) => {
        const input = body as Record<string, unknown>;
        return runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.getVectors(ref, {
                vectorBucketName: requiredVectorString(input, 'vectorBucketName'),
                indexName: requiredVectorString(input, 'indexName'),
                keys: input.keys as string[],
                returnData: optionalVectorBoolean(input, 'returnData'),
                returnMetadata: optionalVectorBoolean(input, 'returnMetadata'),
            }),
        );
    })
    .post('/vector/ListVectors', { detail: { tags: ["storage", "vector"], summary: "List vectors" } }, async ({ headers, body }) => {
        const input = body as Record<string, unknown>;
        return runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.listVectors(ref, {
                vectorBucketName: requiredVectorString(input, 'vectorBucketName'),
                indexName: requiredVectorString(input, 'indexName'),
                maxResults: optionalVectorNumber(input, 'maxResults'),
                nextToken: optionalVectorString(input, 'nextToken'),
                segmentCount: optionalVectorNumber(input, 'segmentCount'),
                segmentIndex: optionalVectorNumber(input, 'segmentIndex'),
                returnData: optionalVectorBoolean(input, 'returnData'),
                returnMetadata: optionalVectorBoolean(input, 'returnMetadata'),
            }),
        );
    })
    .post('/vector/QueryVectors', { detail: { tags: ["storage", "vector"], summary: "Query vectors" } }, async ({ headers, body }) => {
        const input = body as Record<string, unknown>;
        return runVectorOperation(headers as Record<string, string | undefined>, (ref) =>
            StorageVectorService.queryVectors(ref, {
                vectorBucketName: requiredVectorString(input, 'vectorBucketName'),
                indexName: requiredVectorString(input, 'indexName'),
                queryVector: input.queryVector as { float32: number[] },
                topK: optionalVectorNumber(input, 'topK'),
                filter: input.filter,
                queryText: input.queryText,
                text: input.text,
                returnDistance: optionalVectorBoolean(input, 'returnDistance'),
                returnMetadata: optionalVectorBoolean(input, 'returnMetadata'),
            }),
        );
    })

    // Analytics Buckets remain explicitly unavailable until their query/data plane is implemented.
    .all('/iceberg/*', {
        detail: { tags: ["storage"], summary: "Iceberg analytics stub" },
    }, async ({ set }) => {
        set.status = 501;
        return {
            statusCode: "501",
            error: 'Not Implemented',
            feature: 'storage_iceberg',
            capability: false,
            available: false,
            status: 'unsupported',
            reason: 'storage_iceberg_not_enabled',
            message: 'Storage analytics backed by Iceberg tables are not available on this SupaCloud cluster.',
        };
    });


// ── Shared image transform proxy helper ───────────────────────────
// POST image body directly to the image service instead of a URL fetch.
// This works for both local/JuiceFS and S3 storage backends.
const transformRateLimits = new Map<string, { count: number; windowStart: number }>();
const MAX_TRANSFORMS_PER_MINUTE = 500;

async function proxyToImageTransform(
    ref: string,
    logicalBucket: string,
    filePath: string,
    query: Record<string, string | undefined>,
    set: { headers: Record<string, string> },
    isPublic: boolean = false,
    accept?: string,
): Promise<Response | { message: string }> {
    const now = Date.now();
    const limitState = transformRateLimits.get(ref) || { count: 0, windowStart: now };
    
    if (now - limitState.windowStart > 60000) {
        limitState.count = 0;
        limitState.windowStart = now;
    }
    
    if (limitState.count >= MAX_TRANSFORMS_PER_MINUTE) {
        return status(429, { message: 'Too Many Requests for image transformations. Please try again later.' }) as unknown as { message: string };
    }
    
    limitState.count++;
    transformRateLimits.set(ref, limitState);

    // 1. Read the source image from storage
    const downloadRes = await StorageService.getDownloadResponse(ref, logicalBucket, filePath);
    if (!downloadRes) {
        return status(404, { message: 'Source image not found' }) as unknown as { message: string };
    }
    const sourceInfo = await StorageRLS.getObjectInfo(ref, logicalBucket, filePath, undefined, true);
    const sourceContentType = resolveDownloadContentType(downloadRes, sourceInfo);

    // Raster images and video covers are rendered by the native service. Other
    // types are rejected before the bytes are posted.
    const sourceMediaType = sourceContentType.split(';', 1)[0]?.trim().toLowerCase() || '';
    if (sourceMediaType && !sourceMediaType.startsWith('image/') && !sourceMediaType.startsWith('video/')) {
        return status(400, { message: `Cannot transform non-image file (Content-Type: ${sourceContentType})` }) as unknown as { message: string };
    }

    // The service uses one path grammar for all operations. The operation
    // label selects compatibility defaults while the service maps the query.
    const resizeMode = query.resize || 'cover';
    const operation = query.smartcrop === 'true' || query.smartcrop === '1' || resizeMode === 'smartcrop'
        ? 'smartcrop'
        : query.watermark || query.text || query.image || query.wm || query.wm_text || query.wm_image
            ? 'watermark'
            : query.blur || query.sigma
                ? 'blur'
                : 'standard';

    try {
        // POST the raw image body to the image service (no URL fetch needed).
        const imageBody = await downloadRes.arrayBuffer();
        const transformQuery = query as Record<string, unknown>;
        if (operation === 'smartcrop') {
            delete transformQuery.smartcrop;
            delete transformQuery.smart;
            if (String(transformQuery.resize || '').toLowerCase() === 'smartcrop') delete transformQuery.resize;
        }
        const { request: transformRequest, response: res } = await runImageTransformWithRequest(transformQuery, {
            bytes: imageBody,
            contentType: sourceContentType,
        }, operation, { accept });
        if (!res.ok) {
            const errText = await res.text();
            logger.error(`Image ${operation} transform failed:`, { status: res.status, error: errText });
            return status(502, { message: `Image transform failed: ${errText}`, code: "502" }) as unknown as { message: string };
        }

        set.headers['Content-Type'] = imageTransformOutputContentType(res, transformRequest, sourceContentType) || 'image/webp';

        if (isPublic) {
            set.headers['Cache-Control'] = PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL;
        } else {
            set.headers['Cache-Control'] = 'private, max-age=3600';
        }
        const sourceVersion = String(sourceInfo?.version || sourceInfo?.etag || sourceInfo?.updated_at || sourceInfo?.id || filePath);
        set.headers['ETag'] = imageTransformEtag(sourceVersion, transformRequest);
        if (imageTransformUsesAccept(transformQuery)) set.headers['Vary'] = 'Accept';
        setDownloadDisposition(query as Record<string, string | undefined>, filePath, set as { headers: Record<string, string> });
        set.headers['X-Image-Engine'] = res.headers.get('x-image-engine') || 'supacloud-image/rust';
        return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
    } catch (err: unknown) {
        if (err instanceof ImageTransformRequestError) {
            return status(400, { message: err.message, code: "400" }) as unknown as { message: string };
        }
        logger.error('Image transform proxy error:', { error: err instanceof Error ? err.message : String(err) });
        return status(502, { message: 'Image processing service unavailable', code: "502" }) as unknown as { message: string };
    }
}
