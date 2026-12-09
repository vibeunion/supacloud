import { jsonResponseSchema } from "../utils/json-response-schema";
import { Elysia, t, status } from "elysia";
import { StorageService, migrationJobs } from '../services/storage.service';
import {
    MAX_STORAGE_MIME_TYPE_COUNT,
    MAX_STORAGE_MIME_TYPE_LENGTH,
    STORAGE_BUCKET_ID_PATTERN_SOURCE,
    STORAGE_BUCKET_REVISION_PATTERN_SOURCE,
    STORAGE_MIME_TYPE_PATTERN_SOURCE,
    STORAGE_PROJECT_REF_PATTERN_SOURCE,
    normalizedStorageFileSizeLimit,
    storageBucketInputError,
} from "../services/storage-bucket-contract";
import { createProjectStorageConfigRoutes } from "./project-storage-config";
import { projectStorageService } from "../services/project-storage.service";
import { getLegacyStorageDriver } from "../services/storage.adapter";
import { ProjectStorageError } from "../services/project-storage-contract";
import { StorageRLS } from "../services/storage-rls";
import { storageCapacityRejection } from "../services/tenant-capacity";
import { StorageVectorError, StorageVectorService } from "../services/storage-vector.service";
import { logger } from "../utils/logger";
import { config } from "../config";
import { requireAdminAuth, requireProjectOrAdminAuth } from "../middleware/auth";
import {
    buildImageTransformRequest,
    checkImageTransformHealth,
    ImageTransformRequestError,
    imageTransformEtag,
    imageTransformOutputContentType,
    imageTransformUsesAccept,
    PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL,
    resolveImageTransformMaxBytes,
    runImageTransform,
    runImageTransformWithRequest,
    runPdfMetaTransform,
    runPdfPageTransform,
    runVideoFrameTransform,
    runVideoMetaTransform,
} from "../services/image-transform.service";
import { hasTransformQuery } from "./storage-compat.helpers";

const ErrorResponse = t.Object({ message: t.String() });
const SuccessResponse = t.Object({ success: t.Boolean(), message: t.String() });
const StorageProjectRef = t.String({ pattern: STORAGE_PROJECT_REF_PATTERN_SOURCE });
const StorageBucketId = t.String({ pattern: STORAGE_BUCKET_ID_PATTERN_SOURCE });
const StorageBucketRevision = t.String({ pattern: STORAGE_BUCKET_REVISION_PATTERN_SOURCE });
const StorageFileSizeLimit = t.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const StorageMimeType = t.String({
    minLength: 1,
    maxLength: MAX_STORAGE_MIME_TYPE_LENGTH,
    pattern: STORAGE_MIME_TYPE_PATTERN_SOURCE,
});
const StorageAllowedMimeTypes = t.Array(StorageMimeType, { maxItems: MAX_STORAGE_MIME_TYPE_COUNT });
const StorageProjectParams = t.Object({ ref: StorageProjectRef });
const StorageBucketParams = t.Object({ ref: StorageProjectRef, id: StorageBucketId });
const StorageBucketCreateBody = t.Object({
    name: StorageBucketId,
    id: t.Optional(StorageBucketId),
    public: t.Optional(t.Boolean()),
    file_size_limit: t.Optional(StorageFileSizeLimit),
    allowed_mime_types: t.Optional(StorageAllowedMimeTypes),
});
const StorageBucketUpdateBody = t.Object({
    expected_revision: StorageBucketRevision,
    public: t.Optional(t.Boolean()),
    file_size_limit: t.Optional(StorageFileSizeLimit),
    allowed_mime_types: t.Optional(StorageAllowedMimeTypes),
}, { minProperties: 2 });
const StorageBucketDeleteQuery = t.Object({
    expected_revision: StorageBucketRevision,
    require_empty: t.Literal("true"),
});

type StorageBucketCreateInput = {
    name: string;
    id?: string;
    public?: boolean;
    file_size_limit?: number;
    allowed_mime_types?: string[];
};

type StorageOperationResult = { success: boolean; error?: string };

async function runProjectVectorOperation(ref: string, operation: string, body: Record<string, unknown>) {
    switch (operation) {
        case "CreateVectorBucket":
            return StorageVectorService.createBucket(ref, String(body.vectorBucketName || ""));
        case "DeleteVectorBucket":
            return StorageVectorService.deleteBucket(ref, String(body.vectorBucketName || ""));
        case "GetVectorBucket":
            return StorageVectorService.getBucket(ref, String(body.vectorBucketName || ""));
        case "ListVectorBuckets":
            return StorageVectorService.listBuckets(ref, body);
        case "CreateIndex":
            return StorageVectorService.createIndex(ref, body as Parameters<typeof StorageVectorService.createIndex>[1]);
        case "DeleteIndex":
            return StorageVectorService.deleteIndex(ref, String(body.vectorBucketName || ""), String(body.indexName || ""));
        case "GetIndex":
            return StorageVectorService.getIndex(ref, String(body.vectorBucketName || ""), String(body.indexName || ""));
        case "ListIndexes":
            return StorageVectorService.listIndexes(ref, body as Parameters<typeof StorageVectorService.listIndexes>[1]);
        case "PutVectors":
            return StorageVectorService.putVectors(ref, body as Parameters<typeof StorageVectorService.putVectors>[1]);
        case "DeleteVectors":
            return StorageVectorService.deleteVectors(ref, body as Parameters<typeof StorageVectorService.deleteVectors>[1]);
        case "GetVectors":
            return StorageVectorService.getVectors(ref, body as Parameters<typeof StorageVectorService.getVectors>[1]);
        case "ListVectors":
            return StorageVectorService.listVectors(ref, body as Parameters<typeof StorageVectorService.listVectors>[1]);
        case "QueryVectors":
            return StorageVectorService.queryVectors(ref, body as Parameters<typeof StorageVectorService.queryVectors>[1]);
        default:
            throw new StorageVectorError(`Unknown vector operation '${operation}'`, 404, "ResourceNotFoundException");
    }
}

const MAX_TRANSFORM_SOURCE_BYTES = resolveImageTransformMaxBytes();

function isValidBucketName(bucket: string): boolean {
    return /^[a-zA-Z0-9._-]+$/.test(bucket);
}

function normalizeObjectPath(path: string): string | null {
    const normalized = path.replace(/^\/+/, "");
    if (!normalized || normalized.includes("\\") || /[\x00-\x1f\x7f]/.test(normalized)) return null;
    if (normalized.startsWith("/") || normalized.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return null;
    return normalized;
}

function encodeObjectPath(path: string): string {
    return path.split("/").map(encodeURIComponent).join("/");
}

function publicUrlProtocol(request: Request): "http" | "https" {
    const forwardedProtocol = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    if (forwardedProtocol === "http" || forwardedProtocol === "https") return forwardedProtocol;
    return new URL(request.url).protocol === "http:" ? "http" : "https";
}

function buildPublicObjectUrl(request: Request, projectRef: string, bucket: string, objectPath: string): string {
    const host = `${projectRef}.api.${config.baseDomain}`;
    return `${publicUrlProtocol(request)}://${host}/storage/v1/object/public/${encodeURIComponent(bucket)}/${encodeObjectPath(objectPath)}`;
}

async function ensureImageTransformAccess(request: Request, ref: string, bucket: string) {
    const logicalBucket = await StorageRLS.getLogicalBucket(ref, bucket, undefined, true).catch(() => null);
    if (logicalBucket?.public === true) return undefined;
    return await requireProjectOrAdminAuth(request, ref);
}

type TransformSource = { bytes: ArrayBuffer; contentType: string; version: string };

class TransformSourceTooLargeError extends Error {}

/**
 * Load the source image through the storage driver. Transform routes no longer
 * hand the image service a remote URL: private buckets need no anonymous
 * access and the service HTTP loader is not required.
 */
async function loadTransformSource(ref: string, bucket: string, path: string): Promise<TransformSource | null> {
    if (!isValidBucketName(bucket)) throw new Error("Invalid bucket name");
    const normalizedPath = normalizeObjectPath(path);
    if (!normalizedPath) throw new Error("Invalid object path");
    const response = await StorageService.getDownloadResponse(ref, bucket, normalizedPath);
    if (!response) return null;
    const declaredLength = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_TRANSFORM_SOURCE_BYTES) {
        throw new TransformSourceTooLargeError();
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_TRANSFORM_SOURCE_BYTES) throw new TransformSourceTooLargeError();
    const info = await StorageRLS.getObjectInfo(ref, bucket, normalizedPath, undefined, true).catch(() => null);
    const version = String(info?.version || info?.etag || info?.updated_at || info?.id || normalizedPath);
    return { bytes, contentType: response.headers.get("content-type") || "application/octet-stream", version };
}

async function resolveTransformSource(request: Request, ref: string, bucket: string, path: string | undefined) {
    if (!path) return { error: status(400, { message: "Missing file path", code: "400" }) };
    const authError = await ensureImageTransformAccess(request, ref, bucket);
    if (authError) return { error: status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) }) };
    try {
        const source = await loadTransformSource(ref, bucket, path);
        if (!source) return { error: status(404, { message: "Object not found", code: "404" }) };
        return { source };
    } catch (error) {
        if (error instanceof TransformSourceTooLargeError) return { error: status(413, { message: "Image source too large", code: "413" }) };
        if (error instanceof ProjectStorageError) return { error: status(error.statusCode, { message: error.message, code: error.code }) };
        return { error: status(400, { message: "Invalid source path", code: "400" }) };
    }
}

async function transformRawImageBytes(
    request: Request,
    ref: string,
    query: Record<string, unknown>,
    set: { headers: Record<string, string> },
) {
    const authError = await requireProjectOrAdminAuth(request, ref);
    if (authError) return status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) });

    const sourceContentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "";
    if (!sourceContentType.startsWith("image/")) {
        return status(415, { message: "Image content type is required", code: "415" });
    }

    const declaredLength = Number(request.headers.get("content-length") || "");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_TRANSFORM_SOURCE_BYTES) {
        return status(413, { message: "Image source too large", code: "413" });
    }

    let bytes: ArrayBuffer;
    try {
        bytes = await request.arrayBuffer();
    } catch {
        return status(400, { message: "Invalid image request body", code: "400" });
    }
    if (bytes.byteLength === 0) {
        return status(400, { message: "Image request body is empty", code: "400" });
    }
    if (bytes.byteLength > MAX_TRANSFORM_SOURCE_BYTES) {
        return status(413, { message: "Image source too large", code: "413" });
    }

    try {
        const accept = request.headers.get("accept") || undefined;
        const { request: transformRequest, response: result } = await runImageTransformWithRequest(
            query,
            { bytes, contentType: sourceContentType },
            "standard",
            { accept },
        );
        if (!result.ok) {
            await result.body?.cancel();
            logger.error("Image transform failed:", { status: result.status });
            return status(502, { message: "Image transform failed", code: "502" });
        }

        set.headers["Content-Type"] =
            imageTransformOutputContentType(result, transformRequest, sourceContentType) || "image/webp";
        set.headers["Cache-Control"] = "private, max-age=3600";
        if (imageTransformUsesAccept(query)) set.headers["Vary"] = "Accept";
        set.headers["X-Image-Engine"] = result.headers.get("x-image-engine") || "supacloud-image/rust";
        return new Response(result.body, { headers: set.headers as unknown as HeadersInit });
    } catch (error: unknown) {
        if (error instanceof ImageTransformRequestError) {
            return status(400, { message: error.message, code: "400" });
        }
        logger.error("Image transform proxy failed");
        return status(502, { message: "Image processing service unavailable", code: "502" });
    }
}

async function readPdfTransformBody(request: Request, ref: string): Promise<unknown> {
    const authError = await requireProjectOrAdminAuth(request, ref);
    if (authError) return status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) });

    const sourceContentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "";
    if (sourceContentType !== "application/pdf") {
        return status(415, { message: "PDF content type is required", code: "415" });
    }

    const declaredLength = Number(request.headers.get("content-length") || "");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_TRANSFORM_SOURCE_BYTES) {
        return status(413, { message: "PDF source too large", code: "413" });
    }

    let bytes: ArrayBuffer;
    try {
        bytes = await request.arrayBuffer();
    } catch {
        return status(400, { message: "Invalid PDF request body", code: "400" });
    }
    if (bytes.byteLength === 0) {
        return status(400, { message: "PDF request body is empty", code: "400" });
    }
    if (bytes.byteLength > MAX_TRANSFORM_SOURCE_BYTES) {
        return status(413, { message: "PDF source too large", code: "413" });
    }
    return new Uint8Array(bytes);
}

async function readVideoTransformBody(request: Request, ref: string): Promise<unknown> {
    const authError = await requireProjectOrAdminAuth(request, ref);
    if (authError) return status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) });

    const sourceContentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "";
    if (!sourceContentType.startsWith("video/")) {
        return status(415, { message: "Video content type is required", code: "415" });
    }

    const declaredLength = Number(request.headers.get("content-length") || "");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_TRANSFORM_SOURCE_BYTES) {
        return status(413, { message: "Video source too large", code: "413" });
    }

    let bytes: ArrayBuffer;
    try {
        bytes = await request.arrayBuffer();
    } catch {
        return status(400, { message: "Invalid video request body", code: "400" });
    }
    if (bytes.byteLength === 0) {
        return status(400, { message: "Video request body is empty", code: "400" });
    }
    if (bytes.byteLength > MAX_TRANSFORM_SOURCE_BYTES) {
        return status(413, { message: "Video source too large", code: "413" });
    }
    return new Uint8Array(bytes);
}

function logStorageMetadataFailure(message: string, ref: string, bucketName: string, error: unknown): void {
    logger.error(message, {
        ref,
        bucketName,
        error: error instanceof Error ? error.message : String(error),
    });
}

async function createLogicalStorageBucket(ref: string, bucketName: string, input: StorageBucketCreateInput): Promise<StorageOperationResult> {
    try {
        const created = await StorageRLS.createLogicalBucketAsAdmin(ref, {
            id: bucketName,
            name: bucketName,
            public: input.public ?? false,
            fileSizeLimit: input.file_size_limit,
            allowedMimeTypes: input.allowed_mime_types,
        });
        return created ? { success: true } : { success: false, error: "Bucket already exists" };
    } catch (error: unknown) {
        logStorageMetadataFailure("Failed to persist Studio storage bucket metadata", ref, bucketName, error);
        return { success: false, error: "Failed to persist bucket metadata" };
    }
}

async function rollbackLogicalStorageBucket(ref: string, bucketName: string): Promise<void> {
    try {
        await StorageRLS.deleteLogicalBucketAsAdmin(ref, bucketName);
    } catch (error: unknown) {
        logStorageMetadataFailure("Failed to roll back Studio storage bucket metadata", ref, bucketName, error);
    }
}

async function createStorageBucket(ref: string, input: StorageBucketCreateInput) {
    const bucketName = input.name || input.id || "";
    const inputError = storageBucketInputError(ref, bucketName, input);
    if (inputError) return { bucketName, storageResult: { success: false, error: inputError } };
    const logicalResult = await createLogicalStorageBucket(ref, bucketName, input);
    if (!logicalResult.success) return { bucketName, storageResult: logicalResult };
    const storageResult = await StorageService.createBucket(ref, bucketName);
    if (!storageResult.success) await rollbackLogicalStorageBucket(ref, bucketName);
    return { bucketName, storageResult };
}

function mergeStorageBuckets(
    physicalBuckets: Array<Record<string, unknown>>,
    logicalBuckets: Array<Record<string, unknown>>,
): Record<string, unknown>[] {
    const bucketsById = new Map<string, Record<string, unknown>>();
    for (const bucket of physicalBuckets) bucketsById.set(String(bucket.id), bucket);
    for (const bucket of logicalBuckets) {
        const id = String(bucket.id);
        bucketsById.set(id, { ...bucketsById.get(id), ...bucket, id });
    }
    return Array.from(bucketsById.values()).map((bucket) => ({
        ...bucket,
        file_size_limit: normalizedStorageFileSizeLimit(bucket.file_size_limit),
        allowed_mime_types: bucket.allowed_mime_types ?? null,
        revision: typeof bucket.revision === "string" ? bucket.revision : null,
    }));
}

async function listStorageBuckets(ref: string): Promise<Record<string, unknown>[]> {
    const [physicalBuckets, logicalBuckets] = await Promise.all([
        StorageService.listBuckets(ref),
        StorageRLS.listLogicalBucketsAsAdmin(ref),
    ]);
    return mergeStorageBuckets(physicalBuckets, logicalBuckets);
}

async function listLegacyStorageBuckets(ref: string): Promise<Record<string, unknown>[]> {
    if (ref === "default") return await StorageService.listBuckets(ref);
    return await listStorageBuckets(ref);
}

async function deleteStorageBucket(ref: string, bucketName: string, expectedRevision: string) {
    return await StorageService.deleteEmptyBucketAtRevision(ref, bucketName, expectedRevision);
}

function storageMutationStatus(error: string | undefined): 400 | 404 | 409 | 500 {
    if (error?.startsWith("Invalid ")) return 400;
    if (error === "Bucket not found") return 404;
    return error === "Bucket already exists"
        || error === "Bucket is not empty"
        || error === "Bucket revision conflict"
        ? 409
        : 500;
}

// ── Storage Routes ────────────────────────────────────────────────
export const storageRoutes = new Elysia({ prefix: "/v1/storage" })
    .get('/status', { detail: { tags: ["storage"], summary: "Get storage service status" } }, async () => {
        return await StorageService.getStatus();
    })
    .get('/:ref/buckets', { detail: { tags: ["storage"], summary: "List storage buckets for a project" } }, async ({ params, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status, authError.body);
        return await listLegacyStorageBuckets(params.ref);
    })
    .post('/:ref/buckets', {
        body: StorageBucketCreateBody,
        detail: { tags: ["storage"], summary: "Create a storage bucket for a project" },
    }, async ({ params, body, set, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status, authError.body);
        const { bucketName, storageResult } = await createStorageBucket(params.ref, body);
        if (!storageResult.success) {
            set.status = storageMutationStatus(storageResult.error);
            return { message: storageResult.error || "Failed to create bucket", code: String(set.status) };
        }
        return { id: bucketName, name: bucketName, public: body.public || false };
    })
    .get('/:ref/buckets/:name/files', { detail: { tags: ["storage"], summary: "List files in a storage bucket" } }, async ({ params, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status, authError.body);
        return await StorageService.listFiles(params.ref, params.name);
    })
    .get('/:ref/buckets/:name/files/public-url', {
        query: t.Object({ path: t.String() }),
        detail: { tags: ["storage"], summary: "Get a public URL for a file in a public bucket" },
    }, async ({ params, query, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) });

        const objectPath = normalizeObjectPath(query.path);
        if (!objectPath) return status(400, { message: "Invalid object path", code: "400" });

        const bucket = await StorageRLS.getLogicalBucket(params.ref, params.name, undefined, true);
        if (!bucket) return status(404, { message: "Bucket not found", code: "404" });
        if (bucket.public !== true) {
            return status(409, { message: "Bucket must be public before copying a public URL", code: "409" });
        }

        return { public_url: buildPublicObjectUrl(request, params.ref, params.name, objectPath) };
    })
    .get('/:ref/buckets/:name/files/content', {
        query: t.Object({ path: t.String() }),
        detail: { tags: ["storage"], summary: "Download or preview a storage file" },
    }, async ({ params, query, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) });

        const objectPath = normalizeObjectPath(query.path);
        if (!objectPath) return status(400, { message: "Invalid object path", code: "400" });
        const response = await StorageService.getDownloadResponse(params.ref, params.name, objectPath);
        if (!response) return status(404, { message: "File not found", code: "404" });
        return response;
    })
    .delete('/:ref/buckets/:name/files/content', {
        query: t.Object({ path: t.String() }),
        detail: { tags: ["storage"], summary: "Delete a storage file" },
    }, async ({ params, query, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) });

        const objectPath = normalizeObjectPath(query.path);
        if (!objectPath) return status(400, { message: "Invalid object path", code: "400" });
        const success = await StorageService.deleteFile(params.ref, params.name, objectPath);
        if (!success) return status(500, { message: "Delete failed", code: "500" });
        return { success: true };
    })
    .post('/:ref/buckets/:name/upload', {
        body: t.Object({
            file: t.File(),
            path: t.Optional(t.String()),
        }),
        response: {
            200: SuccessResponse,
            400: ErrorResponse,
            401: ErrorResponse,
            403: ErrorResponse,
            429: ErrorResponse,
            500: ErrorResponse,
            503: ErrorResponse,
        },
        detail: { tags: ["storage"], summary: "Upload a file to a storage bucket" },
    }, async ({ params, body, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) });
        const file = body.file;
        if (!file) return status(400, { message: 'No file provided', code: '400' });
        const targetPath = typeof body.path === 'string' && body.path.trim().length > 0
            ? body.path.replace(/^\/+/, '')
            : file.name;
        if (!targetPath) return status(400, { message: 'No file path provided', code: '400' });
        const capacity = await storageCapacityRejection({
            ref: params.ref, bucket: params.name, objectName: targetPath, additionalBytes: file.size,
        });
        if (capacity) return status(capacity.status, { message: String(capacity.body.message), code: String(capacity.body.code) });
        const fileData = typeof file.stream === 'function' ? file.stream() : file;
        const success = await StorageService.uploadFile(
            params.ref,
            params.name,
            targetPath,
            fileData,
            file.type || 'application/octet-stream',
        );
        if (!success) return status(500, { message: 'Failed to upload file', code: '500' });
        return { success: true, message: 'File uploaded successfully' };
    })
    .delete('/:ref/buckets/:name/files/:filename', {
        response: {
            200: SuccessResponse,
            401: ErrorResponse,
            403: ErrorResponse,
            500: ErrorResponse,
        },
        detail: { tags: ["storage"], summary: "Delete a file from a storage bucket" },
    }, async ({ params, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) });
        const success = await StorageService.deleteFile(params.ref, params.name, params.filename);
        if (!success) return status(500, { message: 'Failed to delete file', code: '500' });
        return { success: true, message: 'File deleted successfully' };
    })
    .post('/migrate', {
        body: t.Object({
            s3Url: t.String(),
            credentials: t.Object({
                access_key: t.String(),
                secret_key: t.String(),
                endpoint: t.String(),
            }),
        }),
        response: {
            200: jsonResponseSchema,
            400: ErrorResponse,
            401: ErrorResponse,
            403: ErrorResponse,
        },
        detail: { tags: ["storage"], summary: "Start a storage migration job" },
    }, async ({ body, request, set }) => {
        const authError = await requireAdminAuth(request);
        if (authError) {
            set.status = authError.status;
            return { message: authError.body.error, code: String(authError.status) };
        }
        if (!body.s3Url || !body.credentials) return status(400, { message: 'Missing migration parameters', code: '400' });
        return await StorageService.startMigration(body.s3Url, body.credentials);
    })
    .get('/migrate/:jobId', {
        params: t.Object({
            jobId: t.String()
        }),
        response: {
            200: t.Object({
                id: t.String(),
                status: t.String(),
                progress: t.Number(),
                logs: t.Array(t.String()),
                createdAt: t.Any(),
                updatedAt: t.Any()
            }),
            401: ErrorResponse,
            403: ErrorResponse,
            404: ErrorResponse
        },
        detail: { tags: ["storage"], summary: "Get storage migration job status" },
    }, async ({ params, request, set }) => {
        const authError = await requireAdminAuth(request);
        if (authError) {
            set.status = authError.status;
            return { message: authError.body.error, code: String(authError.status) };
        }
        const jobId = params.jobId;
        const job = migrationJobs.get(jobId);

        if (!job) {
            set.status = 404;
            return { message: 'Migration job not found', code: '404' };
        }

        return {
            id: job.id,
            status: job.status,
            progress: job.progress,
            logs: job.logs,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt
        };
    })

    // ── Supabase-compatible Image Transform (native image service) ──
    // Matches: GET /v1/storage/:ref/render/image/public/:bucket/*
    // This is the exact pattern that supabase-js SDK sends for .download(path, { transform })
    .get('/:ref/render/image/public/:bucket/*', { detail: { tags: ["storage"], summary: "Render a public image with transforms" } }, async ({ params, query, request, set }) => {
        const bucket = params.bucket;
        const resolved = await resolveTransformSource(request, params.ref, bucket, params['*']);
        if ('error' in resolved) return resolved.error;

        try {
            const { request: transformRequest, response: res } = await runImageTransformWithRequest(
                query as Record<string, unknown>,
                resolved.source,
                "standard",
                { accept: request.headers.get("accept") || undefined },
            );
            if (!res.ok) {
                await res.body?.cancel();
                logger.error("Image transform failed:", { status: res.status });
                return status(502, { message: "Image transform failed", code: "502" });
            }

            // Stream the processed image back to client with caching headers
            set.headers['Content-Type'] = imageTransformOutputContentType(res, transformRequest, resolved.source.contentType) || "image/webp";
            set.headers['Cache-Control'] = PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL;
            set.headers['ETag'] = imageTransformEtag(resolved.source.version, transformRequest);
            if (imageTransformUsesAccept(query as Record<string, unknown>)) set.headers['Vary'] = 'Accept';
            set.headers['X-Image-Engine'] = res.headers.get('x-image-engine') || 'supacloud-image/rust';
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch (err: unknown) {
            if (err instanceof ImageTransformRequestError) {
                return status(400, { message: err.message, code: "400" });
            }
            logger.error('Image transform proxy failed');
            return status(502, { message: 'Image processing service unavailable', code: '502' });
        }
    })

    // POST /v1/storage/:ref/transform/pdf/meta
    // Proxied to the standalone image service for authenticated PDF bytes.
    .post('/:ref/transform/pdf/meta', { detail: { tags: ["storage"], summary: "Read authenticated PDF metadata" } }, async ({ params, request, set }) => {
        const body = await readPdfTransformBody(request, params.ref);
        if (!(body instanceof Uint8Array)) return body;
        try {
            const res = await runPdfMetaTransform(body);
            if (res.status === 400 || res.status === 422) {
                const message = await res.text();
                return status(res.status, { message: message || "PDF processing error", code: String(res.status) });
            }
            if (!res.ok) {
                await res.body?.cancel();
                return status(502, { message: "PDF processing service unavailable", code: "502" });
            }
            set.headers["Content-Type"] = "application/json";
            set.headers["Cache-Control"] = "private, no-store";
            set.headers["X-Image-Engine"] = res.headers.get("x-image-engine") || "supacloud-image/rust";
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch {
            logger.error("PDF metadata inspection failed");
            return status(502, { message: "PDF processing service unavailable", code: "502" });
        }
    })

    // POST /v1/storage/:ref/transform/pdf/page/:page?dpi=120
    // The page endpoint deliberately returns PNG so callers can feed it into OCR.
    .post('/:ref/transform/pdf/page/:page', { detail: { tags: ["storage"], summary: "Render an authenticated PDF page" } }, async ({ params, query, request, set }) => {
        const page = Number(params.page);
        const dpi = query.dpi === undefined ? 120 : Number(query.dpi);
        if (!Number.isInteger(page) || page < 1 || !Number.isInteger(dpi) || dpi < 36 || dpi > 600) {
            return status(400, { message: "PDF page and dpi must be valid positive integers", code: "400" });
        }
        const body = await readPdfTransformBody(request, params.ref);
        if (!(body instanceof Uint8Array)) return body;
        try {
            const res = await runPdfPageTransform(body, page, dpi);
            if (res.status === 400 || res.status === 422) {
                const message = await res.text();
                return status(res.status, { message: message || "PDF processing error", code: String(res.status) });
            }
            if (!res.ok) {
                await res.body?.cancel();
                return status(502, { message: "PDF processing service unavailable", code: "502" });
            }
            set.headers["Content-Type"] = "image/png";
            set.headers["Cache-Control"] = "private, max-age=3600";
            set.headers["X-Image-Engine"] = res.headers.get("x-image-engine") || "supacloud-image/rust";
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch {
            logger.error("PDF page rendering failed");
            return status(502, { message: "PDF processing service unavailable", code: "502" });
        }
    })

    // POST /v1/storage/:ref/transform/video/meta
    // Proxied to the standalone image service for authenticated video bytes.
    .post('/:ref/transform/video/meta', { detail: { tags: ["storage"], summary: "Read authenticated video metadata" } }, async ({ params, request, set }) => {
        const body = await readVideoTransformBody(request, params.ref);
        if (!(body instanceof Uint8Array)) return body;
        try {
            const sourceContentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "video/mp4";
            const res = await runVideoMetaTransform(body, sourceContentType);
            if (res.status === 400 || res.status === 422) {
                const message = await res.text();
                return status(res.status, { message: message || "Video processing error", code: String(res.status) });
            }
            if (!res.ok) {
                await res.body?.cancel();
                return status(502, { message: "Video processing service unavailable", code: "502" });
            }
            set.headers["Content-Type"] = "application/json";
            set.headers["Cache-Control"] = "private, no-store";
            set.headers["X-Image-Engine"] = res.headers.get("x-image-engine") || "supacloud-image/rust";
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch {
            logger.error("Video metadata inspection failed");
            return status(502, { message: "Video processing service unavailable", code: "502" });
        }
    })

    // POST /v1/storage/:ref/transform/video/frame?second=0&width=640&format=webp
    // Extracts a video frame (defaults to second=0, the first-frame cover) via
    // the standalone image service and optionally transforms it.
    .post('/:ref/transform/video/frame', { detail: { tags: ["storage"], summary: "Extract a video frame cover as an image" } }, async ({ params, query, request, set }) => {
        const rawQuery = query as Record<string, unknown>;
        const rawSecond = rawQuery.second ?? rawQuery.video_thumbnail_second ?? rawQuery.vts;
        const second = rawSecond === undefined ? 0 : Number(rawSecond);
        if (!Number.isFinite(second) || second < 0) {
            return status(400, { message: "second must be a non-negative number", code: "400" });
        }
        const body = await readVideoTransformBody(request, params.ref);
        if (!(body instanceof Uint8Array)) return body;

        const imageQuery: Record<string, unknown> = { ...rawQuery };
        delete imageQuery.second;
        delete imageQuery.video_thumbnail_second;
        delete imageQuery.vts;

        try {
            const sourceContentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "video/mp4";
            const accept = request.headers.get("accept") || undefined;
            const transformRequest = hasTransformQuery(imageQuery)
                ? buildImageTransformRequest(imageQuery, "standard", accept)
                : undefined;
            const res = await runVideoFrameTransform(body, sourceContentType, second, transformRequest, accept);
            if (res.status === 400 || res.status === 415 || res.status === 422) {
                const message = await res.text();
                return status(res.status, { message: message || "Video processing error", code: String(res.status) });
            }
            if (!res.ok) {
                await res.body?.cancel();
                return status(502, { message: "Video processing service unavailable", code: "502" });
            }
            set.headers["Content-Type"] = transformRequest
                ? (imageTransformOutputContentType(res, transformRequest, "image/png") || "image/webp")
                : (res.headers.get("Content-Type") || "image/png");
            set.headers["Cache-Control"] = "private, max-age=3600";
            if (transformRequest && imageTransformUsesAccept(imageQuery)) set.headers["Vary"] = "Accept";
            set.headers["X-Image-Engine"] = res.headers.get("x-image-engine") || "supacloud-image/rust";
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch (error: unknown) {
            if (error instanceof ImageTransformRequestError) {
                return status(400, { message: error.message, code: "400" });
            }
            logger.error("Video frame extraction failed");
            return status(502, { message: "Video processing service unavailable", code: "502" });
        }
    })

    // POST /v1/storage/:ref/transform/bytes
    // For business-owned S3/QNAP objects that are not registered in SupaCloud Storage.
    .post('/:ref/transform/bytes', { detail: { tags: ["storage"], summary: "Transform an authenticated image byte stream" } }, async ({ params, query, request, set }) => {
        return await transformRawImageBytes(
            request,
            params.ref,
            query as Record<string, unknown>,
            set as { headers: Record<string, string> },
        );
    })

    // ── Native image features ─────────────────────────────────────

    // Smart Crop: focus-point aware crop
    // GET /v1/storage/:ref/transform/smartcrop/:bucket/*?width=300&height=300
    .get('/:ref/transform/smartcrop/:bucket/*', { detail: { tags: ["storage"], summary: "Smart crop an image with focus detection" } }, async ({ params, query, request, set }) => {
        const resolved = await resolveTransformSource(request, params.ref, params.bucket, params['*']);
        if ('error' in resolved) return resolved.error;
        try {
            const transformQuery = { ...query, width: query.width || 300, height: query.height || 300, smartcrop: true };
            const { request: transformRequest, response: res } = await runImageTransformWithRequest(
                transformQuery,
                resolved.source,
                "smartcrop",
                { accept: request.headers.get("accept") || undefined },
            );
            if (!res.ok) { await res.body?.cancel(); return status(502, { message: 'Image transform failed', code: '502' }); }
            set.headers['Content-Type'] = imageTransformOutputContentType(
                res,
                transformRequest,
                resolved.source.contentType,
            ) || 'image/webp';
            set.headers['Cache-Control'] = PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL;
            set.headers['ETag'] = imageTransformEtag(resolved.source.version, transformRequest);
            if (imageTransformUsesAccept(transformQuery)) set.headers['Vary'] = 'Accept';
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch (err: unknown) {
            if (err instanceof ImageTransformRequestError) {
                return status(400, { message: err.message, code: "400" });
            }
            return status(502, { message: 'Smartcrop service unavailable', code: '502' });
        }
    })

    // Watermark: overlay text or image watermark
    // GET /v1/storage/:ref/transform/watermark/:bucket/*?text=ACME&font=sans&opacity=0.5
    .get('/:ref/transform/watermark/:bucket/*', { detail: { tags: ["storage"], summary: "Apply watermark to an image" } }, async ({ params, query, request, set }) => {
        const resolved = await resolveTransformSource(request, params.ref, params.bucket, params['*']);
        if ('error' in resolved) return resolved.error;
        try {
            const transformQuery = {
                ...query,
                text: query.text || 'SupaCloud',
                font: query.font || 'sans bold 14',
                opacity: query.opacity || 0.3,
                quality: query.quality || 85,
            };
            const { request: transformRequest, response: res } = await runImageTransformWithRequest(
                transformQuery,
                resolved.source,
                "watermark",
                { accept: request.headers.get("accept") || undefined },
            );
            if (!res.ok) { await res.body?.cancel(); return status(502, { message: 'Image transform failed', code: '502' }); }
            set.headers['Content-Type'] = imageTransformOutputContentType(
                res,
                transformRequest,
                resolved.source.contentType,
            ) || 'image/webp';
            set.headers['Cache-Control'] = PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL;
            set.headers['ETag'] = imageTransformEtag(resolved.source.version, transformRequest);
            if (imageTransformUsesAccept(transformQuery)) set.headers['Vary'] = 'Accept';
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch (err: unknown) {
            if (err instanceof ImageTransformRequestError) {
                return status(400, { message: err.message, code: "400" });
            }
            return status(502, { message: 'Watermark service unavailable', code: '502' });
        }
    })

    // Blur: apply gaussian blur (useful for placeholder images / LQIP)
    // GET /v1/storage/:ref/transform/blur/:bucket/*?sigma=10&width=20
    .get('/:ref/transform/blur/:bucket/*', { detail: { tags: ["storage"], summary: "Apply gaussian blur to an image" } }, async ({ params, query, request, set }) => {
        const resolved = await resolveTransformSource(request, params.ref, params.bucket, params['*']);
        if ('error' in resolved) return resolved.error;
        try {
            const transformQuery = {
                ...query,
                sigma: query.sigma || 10,
                quality: query.quality || 60,
            };
            const { request: transformRequest, response: res } = await runImageTransformWithRequest(
                transformQuery,
                resolved.source,
                "blur",
                { accept: request.headers.get("accept") || undefined },
            );
            if (!res.ok) { await res.body?.cancel(); return status(502, { message: 'Image transform failed', code: '502' }); }
            set.headers['Content-Type'] = imageTransformOutputContentType(
                res,
                transformRequest,
                resolved.source.contentType,
            ) || 'image/webp';
            set.headers['Cache-Control'] = PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL;
            set.headers['ETag'] = imageTransformEtag(resolved.source.version, transformRequest);
            if (imageTransformUsesAccept(transformQuery)) set.headers['Vary'] = 'Accept';
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch (err: unknown) {
            if (err instanceof ImageTransformRequestError) {
                return status(400, { message: err.message, code: "400" });
            }
            return status(502, { message: 'Blur service unavailable', code: '502' });
        }
    })

    // Image Info: extract metadata (dimensions, EXIF, color space) without downloading full image
    // GET /v1/storage/:ref/transform/info/:bucket/*
    .get('/:ref/transform/info/:bucket/*', { detail: { tags: ["storage"], summary: "Get image metadata and dimensions" } }, async ({ params, request, query }) => {
        const resolved = await resolveTransformSource(request, params.ref, params.bucket, params['*']);
        if ('error' in resolved) return resolved.error;
        try {
            const res = await runImageTransform(query as Record<string, unknown>, resolved.source, "info");
            if (!res.ok) { await res.body?.cancel(); return status(502, { message: 'Image transform failed', code: '502' }); }
            return res.json();
        } catch (err: unknown) {
            if (err instanceof ImageTransformRequestError) {
                return status(400, { message: err.message, code: "400" });
            }
            return status(502, { message: 'Image info service unavailable', code: '502' });
        }
    })

    // Thumbnail: generate a small, fast thumbnail (great for file browsers / galleries)
    // GET /v1/storage/:ref/transform/thumbnail/:bucket/*?width=150
    .get('/:ref/transform/thumbnail/:bucket/*', { detail: { tags: ["storage"], summary: "Generate a thumbnail for an image" } }, async ({ params, query, request, set }) => {
        const resolved = await resolveTransformSource(request, params.ref, params.bucket, params['*']);
        if ('error' in resolved) return resolved.error;
        try {
            const transformQuery = {
                ...query,
                width: query.width || 150,
                quality: query.quality || 70,
            };
            const { request: transformRequest, response: res } = await runImageTransformWithRequest(
                transformQuery,
                resolved.source,
                "thumbnail",
                { accept: request.headers.get("accept") || undefined },
            );
            if (!res.ok) { await res.body?.cancel(); return status(502, { message: 'Image transform failed', code: '502' }); }
            set.headers['Content-Type'] = imageTransformOutputContentType(
                res,
                transformRequest,
                resolved.source.contentType,
            ) || 'image/webp';
            set.headers['Cache-Control'] = PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL;
            set.headers['ETag'] = imageTransformEtag(resolved.source.version, transformRequest);
            if (imageTransformUsesAccept(transformQuery)) set.headers['Vary'] = 'Accept';
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch (err: unknown) {
            if (err instanceof ImageTransformRequestError) {
                return status(400, { message: err.message, code: "400" });
            }
            return status(502, { message: 'Thumbnail service unavailable', code: '502' });
        }
    })

    // Health check for the native image service
    .get('/image-transform/health', { detail: { tags: ["storage"], summary: "Check image transform service health" } }, async () => {
        try {
            const res = await checkImageTransformHealth();
            if (!res.ok) return { status: 'unhealthy', statusCode: res.status };
            const payload = await res.json().catch(() => ({})) as { engine?: string };
            return { status: 'healthy', engine: payload.engine || 'supacloud-image/rust' };
        } catch (err: unknown) {
            logger.warn(`[Storage] Image service health check failed: ${(err as Error).message}`);
            return { status: 'unreachable', message: 'Cannot connect to image transform service' };
        }
    });

const existingProjectStorageRoutes = new Elysia({ prefix: "/v1/projects/:ref/storage" })
    .get('/buckets', {
        params: StorageProjectParams,
        detail: { tags: ["storage"], summary: "List project storage buckets" },
    }, async ({ params, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status, authError.body);
        return await listStorageBuckets(params.ref);
    })
    .post('/buckets', {
        params: StorageProjectParams,
        body: StorageBucketCreateBody,
        detail: { tags: ["storage"], summary: "Create a storage bucket" },
    }, async ({ params, body, set, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status, authError.body);
        const { bucketName, storageResult } = await createStorageBucket(params.ref, body);
        if (!storageResult.success) {
            set.status = storageMutationStatus(storageResult.error);
            return { message: storageResult.error || "Failed to create bucket", code: String(set.status) };
        }
        return { id: bucketName, name: bucketName, public: body.public || false };
    })
    .get('/buckets/:id', {
        params: StorageBucketParams,
        detail: { tags: ["storage"], summary: "Get a storage bucket by ID" },
    }, async ({ params, set, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status, authError.body);
        const buckets = await listStorageBuckets(params.ref);
        const bucket = (buckets as Array<Record<string, unknown>>).find((b: Record<string, unknown>) => b.id === params.id || b.name === params.id);
        if (!bucket) {
            set.status = 404;
            return { message: "Bucket not found", code: "404" };
        }
        return bucket;
    })
    .put('/buckets/:id', {
        params: StorageBucketParams,
        body: StorageBucketUpdateBody,
        detail: { tags: ["storage"], summary: "Update a storage bucket" },
    }, async ({ params, body, set, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status, authError.body);
        const result = await StorageService.updateBucket(params.ref, params.id, {
            public: body.public,
            file_size_limit: body.file_size_limit,
            allowed_mime_types: body.allowed_mime_types,
        }, body.expected_revision);

        if (!result.success) {
            set.status = result.error === "Bucket not found" ? 404 : storageMutationStatus(result.error);
            return { message: result.error || "Failed to update bucket", code: String(set.status) };
        }

        return {
            ...result.bucket,
            previous_revision: result.previousRevision,
            new_revision: result.newRevision,
        };
    })
    .post('/vector/:operation', { detail: { tags: ["storage", "vector"], summary: "Manage project vector storage" } }, async ({ params, body, request, set }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status, authError.body);
        try {
            const result = await runProjectVectorOperation(
                params.ref,
                params.operation,
                (body && typeof body === 'object' ? body : {}) as Record<string, unknown>,
            );
            if (result === undefined) {
                set.status = 200;
                return '';
            }
            return result;
        } catch (error: unknown) {
            if (error instanceof StorageVectorError) {
                return status(error.statusCode, {
                    statusCode: String(error.statusCode),
                    error: error.code,
                    message: error.message,
                });
            }
            logger.error('[Storage] Project vector operation failed', {
                ref: params.ref,
                operation: params.operation,
                error: error instanceof Error ? error.message : String(error),
            });
            return status(500, { statusCode: "500", error: "InternalError", message: "Vector storage operation failed" });
        }
    })
    .delete('/buckets/:id', {
        params: StorageBucketParams,
        query: StorageBucketDeleteQuery,
        detail: { tags: ["storage"], summary: "Delete a storage bucket" },
    }, async ({ params, query, set, request }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status, authError.body);
        const result = await deleteStorageBucket(params.ref, params.id, query.expected_revision);
        if (!result.success) {
            set.status = storageMutationStatus(result.error);
            return { message: result.error || "Failed to delete bucket", code: String(set.status) };
        }
        return {
            id: params.id,
            deleted: true,
            require_empty: true,
            previous_revision: result.previousRevision,
            new_revision: null,
        };
    });

// Keep admin configuration hooks local to their own plugin.
export const projectStorageRoutes = new Elysia()
    .use(existingProjectStorageRoutes)
    .use(createProjectStorageConfigRoutes({ authorize: requireAdminAuth, storage: projectStorageService, source: getLegacyStorageDriver }));
