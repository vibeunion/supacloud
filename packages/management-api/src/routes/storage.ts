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
    classifyPdfProcessingErrorCode,
    type ImageTransformOperation,
    ImageTransformRequestError,
    imageTransformEtag,
    imageTransformOutputContentType,
    imageTransformUsesAccept,
    parsePdfPagesSpec,
    parseVideoSecondsSpec,
    PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL,
    resolveImageTransformMaxBytes,
    runImageTransformWithRequest,
    runPdfMetaTransform,
    runPdfPagesTransform,
    runPdfPageTransform,
    runVideoFramesTransform,
    runVideoFrameTransform,
    runVideoMetaTransform,
} from "../services/image-transform.service";
import { matchesIfNoneMatch, recordMediaTransformMetric, transformResultCache } from "../services/transform-cache.service";
import { storagePostprocessService } from "../services/storage-postprocess.service";
import { isMimeAllowed, resolveDownloadContentType } from "./storage-compat.helpers";
import { resolveEffectiveObjectUploadLimitBytes } from "../services/storage-upload-limits";
import { getDocumentPreviewConverter, isDocxObjectPath } from "../services/document-preview.service";
import { AppError } from "../utils/errors";

const ErrorResponse = t.Object({ message: t.String() });
const SuccessResponse = t.Object({ success: t.Boolean(), message: t.String() });
const MAX_PREVIEW_SOURCE_BYTES = 64 * 1024 * 1024;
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
    if (logicalBucket?.public === true) return { isPublic: true };
    const authError = await requireProjectOrAdminAuth(request, ref);
    return { isPublic: false, authError };
}

type TransformSource = { bytes: ArrayBuffer; contentType: string; version: string };

class TransformSourceTooLargeError extends Error {}

function extractNativeCacheableVersion(info: Record<string, unknown> | null): string | undefined {
    const raw = info?.version || info?.etag || info?.updated_at || info?.id;
    return raw ? String(raw) : undefined;
}

/**
 * Load the source image through the storage driver. Transform routes no longer
 * hand the image service a remote URL: private buckets need no anonymous
 * access and the service HTTP loader is not required.
 */
async function loadTransformSource(
    ref: string,
    bucket: string,
    normalizedPath: string,
    prefetchedInfo?: Record<string, unknown> | null,
): Promise<TransformSource | null> {
    const knownSize = Number(prefetchedInfo?.size ?? "");
    if (Number.isFinite(knownSize) && knownSize > MAX_TRANSFORM_SOURCE_BYTES) {
        throw new TransformSourceTooLargeError();
    }
    const response = await StorageService.getDownloadResponse(ref, bucket, normalizedPath);
    if (!response) return null;
    const declaredLength = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_TRANSFORM_SOURCE_BYTES) {
        await response.body?.cancel();
        throw new TransformSourceTooLargeError();
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_TRANSFORM_SOURCE_BYTES) throw new TransformSourceTooLargeError();
    const info = prefetchedInfo !== undefined
        ? prefetchedInfo
        : await StorageRLS.getObjectInfo(ref, bucket, normalizedPath, undefined, true).catch(() => null);
    const version = String(
        extractNativeCacheableVersion(info) || response.headers.get("etag") || normalizedPath,
    );
    return { bytes, contentType: resolveDownloadContentType(response, info), version };
}

async function resolveTransformAccessAndMeta(
    request: Request,
    ref: string,
    bucket: string,
    path: string | undefined,
) {
    if (!path) return { error: status(400, { message: "Missing file path", code: "400" }) };
    if (!isValidBucketName(bucket)) return { error: status(400, { message: "Invalid bucket name", code: "400" }) };
    const normalizedPath = normalizeObjectPath(path);
    if (!normalizedPath) return { error: status(400, { message: "Invalid source path", code: "400" }) };

    const access = await ensureImageTransformAccess(request, ref, bucket);
    if (access.authError) {
        return {
            error: status(access.authError.status as 401 | 403, {
                message: access.authError.body.error,
                code: String(access.authError.status),
            }),
        };
    }

    const quarantine = await storagePostprocessService.isObjectQuarantined(ref, bucket, normalizedPath);
    if (quarantine.quarantined) {
        return { error: status(423, { message: quarantine.reason || "Object is quarantined", code: "423" }) };
    }

    const info = await StorageRLS.getObjectInfo(ref, bucket, normalizedPath, undefined, true).catch(() => null);
    return {
        normalizedPath,
        isPublic: access.isPublic,
        info,
    };
}

async function serveNativeImageTransform(
    request: Request,
    ref: string,
    bucket: string,
    path: string | undefined,
    query: Record<string, unknown>,
    operation: ImageTransformOperation,
    set: { headers: Record<string, string> },
    unavailableMessage: string,
) {
    const resolved = await resolveTransformAccessAndMeta(request, ref, bucket, path);
    if ("error" in resolved) return resolved.error;

    const { normalizedPath, isPublic, info } = resolved;
    const cacheControl = isPublic ? PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL : "private, max-age=3600";
    const accept = request.headers.get("accept") || undefined;
    const ifNoneMatch = request.headers.get("if-none-match") || undefined;
    const cacheableVersion = extractNativeCacheableVersion(info);

    let transformRequest: ReturnType<typeof buildImageTransformRequest>;
    try {
        transformRequest = buildImageTransformRequest(query, operation, accept);
    } catch (err: unknown) {
        if (err instanceof ImageTransformRequestError) {
            return status(400, { message: err.message, code: "400" });
        }
        return status(400, { message: "Invalid transform parameters", code: "400" });
    }

    if (cacheableVersion) {
        const etag = imageTransformEtag(cacheableVersion, transformRequest);
        const cacheKey = transformResultCache.buildKey([
            "native-transform", ref, bucket, normalizedPath, cacheableVersion, transformRequest.path,
        ]);
        const cached = transformResultCache.get(cacheKey);
        if (matchesIfNoneMatch(ifNoneMatch, etag)) {
            set.headers["ETag"] = etag;
            set.headers["Cache-Control"] = cacheControl;
            if (imageTransformUsesAccept(query)) set.headers["Vary"] = "Accept";
            if (cached?.pdfPageCount) set.headers["X-PDF-Page-Count"] = cached.pdfPageCount;
            if (cached?.videoDuration) set.headers["X-Video-Duration"] = cached.videoDuration;
            if (cached?.videoWidth) set.headers["X-Video-Width"] = cached.videoWidth;
            if (cached?.videoHeight) set.headers["X-Video-Height"] = cached.videoHeight;
            set.headers["X-Image-Engine"] = cached?.imageEngine || "supacloud-image/rust";
            return new Response(null, { status: 304, headers: set.headers as unknown as HeadersInit });
        }
        if (cached) {
            set.headers["Content-Type"] = cached.contentType;
            set.headers["Cache-Control"] = cacheControl;
            set.headers["ETag"] = cached.etag;
            if (cached.vary) set.headers["Vary"] = cached.vary;
            if (cached.pdfPageCount) set.headers["X-PDF-Page-Count"] = cached.pdfPageCount;
            if (cached.videoDuration) set.headers["X-Video-Duration"] = cached.videoDuration;
            if (cached.videoWidth) set.headers["X-Video-Width"] = cached.videoWidth;
            if (cached.videoHeight) set.headers["X-Video-Height"] = cached.videoHeight;
            set.headers["X-Image-Engine"] = cached.imageEngine;
            set.headers["X-SupaCloud-Transform-Cache"] = "HIT";
            return new Response(cached.bytes as unknown as BodyInit, { headers: set.headers as unknown as HeadersInit });
        }
    }

    const coalesceKey = transformResultCache.buildKey([
        "coalesce-native-transform", ref, bucket, normalizedPath, cacheableVersion || "latest", transformRequest.path,
    ]);

    try {
        const outcome = await transformResultCache.coalesce(coalesceKey, async () => {
            const source = await loadTransformSource(ref, bucket, normalizedPath, info);
            if (!source) {
                return { ok: false as const, statusCode: 404, message: "Object not found", code: "404" };
            }
            const { request: executedRequest, response: res } = await runImageTransformWithRequest(
                query,
                source,
                operation,
                { accept, signal: request.signal },
            );
            if (res.status === 503) {
                const retryAfter = res.headers.get("retry-after") || "2";
                const message = await res.text();
                return {
                    ok: false as const,
                    statusCode: 503,
                    message: message || "Media processing queue saturated",
                    code: "503",
                    retryAfter,
                };
            }
            if (!res.ok) {
                const errText = await res.text();
                logger.error("Image transform failed:", { status: res.status, error: errText });
                if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) {
                    return {
                        ok: false as const,
                        statusCode: res.status,
                        message: errText || "Image transform failed",
                        code: classifyPdfProcessingErrorCode(errText, res.status),
                    };
                }
                return { ok: false as const, statusCode: 502, message: "Image transform failed", code: "502" };
            }

            const contentType = imageTransformOutputContentType(res, executedRequest, source.contentType) || "image/webp";
            const etag = imageTransformEtag(source.version, executedRequest);
            const vary = imageTransformUsesAccept(query) ? "Accept" : undefined;
            const pdfPageCount = res.headers.get("x-pdf-page-count") || undefined;
            const videoDuration = res.headers.get("x-video-duration") || undefined;
            const videoWidth = res.headers.get("x-video-width") || undefined;
            const videoHeight = res.headers.get("x-video-height") || undefined;
            const imageEngine = res.headers.get("x-image-engine") || "supacloud-image/rust";
            const renderedBytes = new Uint8Array(await res.arrayBuffer());

            const effectiveVersion = cacheableVersion || (source.version !== normalizedPath ? source.version : undefined);
            let cacheStatus: "MISS" | "BYPASS" = "BYPASS";
            if (effectiveVersion) {
                const cacheKey = transformResultCache.buildKey([
                    "native-transform", ref, bucket, normalizedPath, effectiveVersion, executedRequest.path,
                ]);
                transformResultCache.set(cacheKey, {
                    bytes: renderedBytes,
                    contentType,
                    etag,
                    vary,
                    pdfPageCount,
                    videoDuration,
                    videoWidth,
                    videoHeight,
                    imageEngine,
                });
                cacheStatus = "MISS";
            }

            return {
                ok: true as const,
                bytes: renderedBytes,
                contentType,
                etag,
                vary,
                pdfPageCount,
                videoDuration,
                videoWidth,
                videoHeight,
                imageEngine,
                cacheStatus,
            };
        });

        if (!outcome.ok) {
            if ("retryAfter" in outcome && outcome.retryAfter) {
                set.headers["Retry-After"] = outcome.retryAfter;
            }
            return status(outcome.statusCode as 400 | 404 | 413 | 415 | 422 | 502 | 503, {
                message: outcome.message,
                code: outcome.code,
            });
        }

        if (matchesIfNoneMatch(ifNoneMatch, outcome.etag)) {
            set.headers["ETag"] = outcome.etag;
            set.headers["Cache-Control"] = cacheControl;
            if (outcome.vary) set.headers["Vary"] = outcome.vary;
            if (outcome.pdfPageCount) set.headers["X-PDF-Page-Count"] = outcome.pdfPageCount;
            if (outcome.videoDuration) set.headers["X-Video-Duration"] = outcome.videoDuration;
            if (outcome.videoWidth) set.headers["X-Video-Width"] = outcome.videoWidth;
            if (outcome.videoHeight) set.headers["X-Video-Height"] = outcome.videoHeight;
            set.headers["X-Image-Engine"] = outcome.imageEngine;
            return new Response(null, { status: 304, headers: set.headers as unknown as HeadersInit });
        }

        set.headers["Content-Type"] = outcome.contentType;
        set.headers["Cache-Control"] = cacheControl;
        set.headers["ETag"] = outcome.etag;
        if (outcome.vary) set.headers["Vary"] = outcome.vary;
        if (outcome.pdfPageCount) set.headers["X-PDF-Page-Count"] = outcome.pdfPageCount;
        if (outcome.videoDuration) set.headers["X-Video-Duration"] = outcome.videoDuration;
        if (outcome.videoWidth) set.headers["X-Video-Width"] = outcome.videoWidth;
        if (outcome.videoHeight) set.headers["X-Video-Height"] = outcome.videoHeight;
        set.headers["X-Image-Engine"] = outcome.imageEngine;
        set.headers["X-SupaCloud-Transform-Cache"] = outcome.cacheStatus;
        return new Response(outcome.bytes as unknown as BodyInit, { headers: set.headers as unknown as HeadersInit });
    } catch (error: unknown) {
        if (error instanceof TransformSourceTooLargeError) return status(413, { message: "Image source too large", code: "413" });
        if (error instanceof ProjectStorageError) return status(error.statusCode, { message: error.message, code: error.code });
        if (error instanceof ImageTransformRequestError) return status(400, { message: error.message, code: "400" });
        logger.error("Image transform proxy failed");
        return status(502, { message: unavailableMessage, code: "502" });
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
            const errText = await result.text();
            logger.error("Image transform failed:", { status: result.status, error: errText });
            if (result.status === 400 || result.status === 413 || result.status === 415 || result.status === 422) {
                return status(result.status, {
                    message: errText || "Image transform failed",
                    code: classifyPdfProcessingErrorCode(errText, result.status),
                });
            }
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
    .post('/:ref/buckets/:name/files/preview', {
        query: t.Object({ path: t.String() }),
        detail: { tags: ["storage"], summary: "Convert a DOCX storage file to PDF for high-fidelity preview" },
    }, async ({ params, query, request, set }) => {
        const authError = await requireProjectOrAdminAuth(request, params.ref);
        if (authError) return status(authError.status as 401 | 403, { message: authError.body.error, code: String(authError.status) });

        const objectPath = normalizeObjectPath(query.path);
        if (!objectPath) return status(400, { message: "Invalid object path", code: "400" });
        if (!isDocxObjectPath(objectPath)) {
            return status(415, { message: "High-fidelity preview supports DOCX files only", code: "415" });
        }

        const converter = getDocumentPreviewConverter();
        if (!converter.enabled) {
            return status(501, { message: "Document preview engine is not configured", code: "DOCUMENT_PREVIEW_UNAVAILABLE" });
        }

        const response = await StorageService.getDownloadResponse(params.ref, params.name, objectPath);
        if (!response) return status(404, { message: "File not found", code: "404" });

        const declaredLength = Number(response.headers.get("content-length") || "");
        if (Number.isFinite(declaredLength) && declaredLength > MAX_PREVIEW_SOURCE_BYTES) {
            await response.body?.cancel().catch(() => undefined);
            return status(413, { message: "Document exceeds the preview size limit", code: "413" });
        }

        let bytes: ArrayBuffer;
        try {
            bytes = await response.arrayBuffer();
        } catch {
            return status(502, { message: "Could not read the stored document", code: "502" });
        }
        if (bytes.byteLength === 0) {
            return status(400, { message: "Document is empty", code: "400" });
        }
        if (bytes.byteLength > MAX_PREVIEW_SOURCE_BYTES) {
            return status(413, { message: "Document exceeds the preview size limit", code: "413" });
        }

        try {
            const result = await converter.convertDocx(new Uint8Array(bytes), request.signal);
            const downloadName = `${objectPath.split("/").pop()?.replace(/\.docx$/i, "") || "document"}.pdf`;
            set.headers["Content-Type"] = "application/pdf";
            set.headers["Content-Disposition"] = `inline; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
            set.headers["Cache-Control"] = "private, no-store";
            set.headers["X-Document-Preview-Engine"] = result.engine;
            const body = result.bytes.buffer.slice(
                result.bytes.byteOffset,
                result.bytes.byteOffset + result.bytes.byteLength,
            ) as ArrayBuffer;
            return new Response(body, { headers: set.headers as unknown as HeadersInit });
        } catch (error) {
            if (error instanceof AppError) {
                return status(error.statusCode as 400 | 413 | 422 | 500 | 501 | 502 | 503, {
                    message: error.message,
                    code: error.code ?? String(error.statusCode),
                });
            }
            logger.error("Document preview conversion failed", {
                ref: params.ref,
                bucket: params.name,
                error: error instanceof Error ? error.message : String(error),
            });
            return status(500, { message: "Document preview conversion failed", code: "500" });
        }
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
            404: ErrorResponse,
            413: ErrorResponse,
            415: ErrorResponse,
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
        const logicalBucket = await StorageRLS.getLogicalBucket(params.ref, params.name, undefined, true).catch(() => null);
        const effectiveLimit = await resolveEffectiveObjectUploadLimitBytes({
            ref: params.ref,
            bucketLimit: logicalBucket?.file_size_limit,
            protocol: "oneshot",
        });
        if (file.size > effectiveLimit.effectiveMaxBytes) {
            return status(413, {
                message: `File size exceeds maximum allowed limit (${effectiveLimit.effectiveMaxBytes} bytes)`,
                code: '413',
            });
        }
        const allowedMimes = logicalBucket?.allowed_mime_types as string[] | null | undefined;
        const effectiveMime = (file.type || 'application/octet-stream').split(';')[0]?.trim() || 'application/octet-stream';
        if (allowedMimes && Array.isArray(allowedMimes) && allowedMimes.length > 0) {
            if (!isMimeAllowed(allowedMimes, effectiveMime)) {
                return status(415, {
                    message: `mime type ${effectiveMime} is not supported`,
                    code: '415',
                });
            }
        }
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
        return await serveNativeImageTransform(
            request,
            params.ref,
            params.bucket,
            params['*'],
            query as Record<string, unknown>,
            "auto",
            set as { headers: Record<string, string> },
            "Image processing service unavailable",
        );
    })

    // POST /v1/storage/:ref/transform/pdf/meta
    // Proxied to the standalone image service for authenticated PDF bytes.
    .post('/:ref/transform/pdf/meta', { detail: { tags: ["storage"], summary: "Read authenticated PDF metadata" } }, async ({ params, request, set }) => {
        const body = await readPdfTransformBody(request, params.ref);
        if (!(body instanceof Uint8Array)) return body;
        try {
            const res = await runPdfMetaTransform(body);
            if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) {
                const message = await res.text();
                return status(res.status, {
                    message: message || "PDF processing error",
                    code: classifyPdfProcessingErrorCode(message, res.status),
                });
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

    // POST /v1/storage/:ref/transform/pdf/page/:page?dpi=150&format=webp&maxWidth=1200
    .post('/:ref/transform/pdf/page/:page', { detail: { tags: ["storage"], summary: "Render an authenticated PDF page" } }, async ({ params, query, request, set }) => {
        const page = Number(params.page);
        const rawQuery = query as Record<string, unknown>;
        const rawDpi = rawQuery.dpi ?? rawQuery.pdf_dpi;
        const dpi = rawDpi === undefined ? 150 : Number(rawDpi);
        if (!Number.isInteger(page) || page < 1 || !Number.isInteger(dpi) || dpi < 36 || dpi > 600) {
            return status(400, { message: "PDF page and dpi must be valid positive integers", code: "400" });
        }
        const body = await readPdfTransformBody(request, params.ref);
        if (!(body instanceof Uint8Array)) return body;

        const imageQuery: Record<string, unknown> = { ...rawQuery };
        delete imageQuery.dpi;
        delete imageQuery.pdf_dpi;
        delete imageQuery.page;

        try {
            const accept = request.headers.get("accept") || undefined;
            const transformRequest = buildImageTransformRequest(imageQuery, "standard", accept);
            const res = await runPdfPageTransform(body, page, dpi, transformRequest, accept, request.signal);
            if (res.status === 503) {
                set.headers["Retry-After"] = res.headers.get("retry-after") || "2";
                const message = await res.text();
                recordMediaTransformMetric({ kind: "pdf", outcome: "error", status: 503, durationMs: 0 });
                return status(503, { message: message || "Media processing queue saturated", code: "503" });
            }
            if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) {
                const message = await res.text();
                recordMediaTransformMetric({ kind: "pdf", outcome: "error", status: res.status, durationMs: 0 });
                return status(res.status, {
                    message: message || "PDF processing error",
                    code: classifyPdfProcessingErrorCode(message, res.status),
                });
            }
            if (!res.ok) {
                await res.body?.cancel();
                return status(502, { message: "PDF processing service unavailable", code: "502" });
            }
            set.headers["Content-Type"] = imageTransformOutputContentType(res, transformRequest, "image/webp") || "image/webp";
            set.headers["Cache-Control"] = "private, max-age=3600";
            if (imageTransformUsesAccept(imageQuery)) set.headers["Vary"] = "Accept";
            const pdfPageCount = res.headers.get("x-pdf-page-count");
            if (pdfPageCount) set.headers["X-PDF-Page-Count"] = pdfPageCount;
            set.headers["X-Image-Engine"] = res.headers.get("x-image-engine") || "supacloud-image/rust";
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch (error: unknown) {
            if (error instanceof ImageTransformRequestError) {
                return status(400, { message: error.message, code: "400" });
            }
            logger.error("PDF page rendering failed");
            return status(502, { message: "PDF processing service unavailable", code: "502" });
        }
    })

    // POST /v1/storage/:ref/transform/pdf/pages?pages=1-6&dpi=150&format=webp
    .post('/:ref/transform/pdf/pages', { detail: { tags: ["storage"], summary: "Batch render multiple authenticated PDF pages in a single parse" } }, async ({ params, query, request, set }) => {
        const rawQuery = query as Record<string, unknown>;
        const pagesSpec = typeof rawQuery.pages === "string" ? rawQuery.pages : "";
        const rawDpi = rawQuery.dpi ?? rawQuery.pdf_dpi;
        const dpi = rawDpi === undefined ? 150 : Number(rawDpi);
        if (!Number.isInteger(dpi) || dpi < 36 || dpi > 600) {
            return status(400, { message: "PDF dpi must be an integer between 36 and 600", code: "400" });
        }

        try {
            parsePdfPagesSpec(pagesSpec, 20);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : "Invalid PDF pages specification";
            return status(400, { message, code: "400" });
        }

        const body = await readPdfTransformBody(request, params.ref);
        if (!(body instanceof Uint8Array)) return body;

        const imageQuery: Record<string, unknown> = { ...rawQuery };
        delete imageQuery.pages;
        delete imageQuery.dpi;
        delete imageQuery.pdf_dpi;
        delete imageQuery.page;

        try {
            const accept = request.headers.get("accept") || undefined;
            const transformRequest = buildImageTransformRequest(imageQuery, "standard", accept);
            const res = await runPdfPagesTransform(body, pagesSpec, dpi, transformRequest, accept, request.signal);
            if (res.status === 503) {
                set.headers["Retry-After"] = res.headers.get("retry-after") || "2";
                const message = await res.text();
                recordMediaTransformMetric({ kind: "pdf", outcome: "error", status: 503, durationMs: 0 });
                return status(503, { message: message || "Media processing queue saturated", code: "503" });
            }
            if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) {
                const message = await res.text();
                recordMediaTransformMetric({ kind: "pdf", outcome: "error", status: res.status, durationMs: 0 });
                return status(res.status, {
                    message: message || "PDF processing error",
                    code: classifyPdfProcessingErrorCode(message, res.status),
                });
            }
            if (!res.ok) {
                await res.body?.cancel();
                return status(502, { message: "PDF processing service unavailable", code: "502" });
            }
            set.headers["Content-Type"] = "application/json";
            set.headers["Cache-Control"] = "private, no-store";
            const pdfPageCount = res.headers.get("x-pdf-page-count");
            if (pdfPageCount) set.headers["X-PDF-Page-Count"] = pdfPageCount;
            set.headers["X-Image-Engine"] = res.headers.get("x-image-engine") || "supacloud-image/rust";
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch (error: unknown) {
            if (error instanceof ImageTransformRequestError) {
                return status(400, { message: error.message, code: "400" });
            }
            logger.error("Batch PDF page rendering failed");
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
            const res = await runVideoMetaTransform(body, sourceContentType, request.signal);
            if (res.status === 503) {
                set.headers["Retry-After"] = res.headers.get("retry-after") || "2";
                const message = await res.text();
                recordMediaTransformMetric({ kind: "video", outcome: "error", status: 503, durationMs: 0 });
                return status(503, { message: message || "Media processing queue saturated", code: "503" });
            }
            if (res.status === 400 || res.status === 422) {
                const message = await res.text();
                recordMediaTransformMetric({ kind: "video", outcome: "error", status: res.status, durationMs: 0 });
                return status(res.status, { message: message || "Video processing error", code: String(res.status) });
            }
            if (!res.ok) {
                await res.body?.cancel();
                return status(502, { message: "Video processing service unavailable", code: "502" });
            }
            set.headers["Content-Type"] = "application/json";
            set.headers["Cache-Control"] = "private, no-store";
            for (const hdr of ["x-video-duration", "x-video-width", "x-video-height"] as const) {
                const v = res.headers.get(hdr);
                if (v) set.headers[hdr] = v;
            }
            set.headers["X-Image-Engine"] = res.headers.get("x-image-engine") || "supacloud-image/rust";
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch {
            logger.error("Video metadata inspection failed");
            return status(502, { message: "Video processing service unavailable", code: "502" });
        }
    })

    // POST /v1/storage/:ref/transform/video/frame?second=0&width=640&format=webp
    // Extracts a video frame (defaults to second=0, the first-frame cover) via
    // the standalone image service and transforms it (defaults to webp or Accept-negotiated).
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
            const transformRequest = buildImageTransformRequest(imageQuery, "standard", accept);
            const res = await runVideoFrameTransform(body, sourceContentType, second, transformRequest, accept, request.signal);
            if (res.status === 503) {
                set.headers["Retry-After"] = res.headers.get("retry-after") || "2";
                const message = await res.text();
                recordMediaTransformMetric({ kind: "video", outcome: "error", status: 503, durationMs: 0 });
                return status(503, { message: message || "Media processing queue saturated", code: "503" });
            }
            if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) {
                const message = await res.text();
                recordMediaTransformMetric({ kind: "video", outcome: "error", status: res.status, durationMs: 0 });
                return status(res.status, { message: message || "Video processing error", code: String(res.status) });
            }
            if (!res.ok) {
                await res.body?.cancel();
                return status(502, { message: "Video processing service unavailable", code: "502" });
            }
            set.headers["Content-Type"] = imageTransformOutputContentType(res, transformRequest, "image/webp") || "image/webp";
            set.headers["Cache-Control"] = "private, max-age=3600";
            if (imageTransformUsesAccept(imageQuery)) set.headers["Vary"] = "Accept";
            for (const hdr of ["x-video-duration", "x-video-width", "x-video-height"] as const) {
                const v = res.headers.get(hdr);
                if (v) set.headers[hdr] = v;
            }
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

    // POST /v1/storage/:ref/transform/video/frames?seconds=0,5,10&format=webp&maxWidth=640
    .post('/:ref/transform/video/frames', { detail: { tags: ["storage"], summary: "Batch extract multiple video frames in a single upload" } }, async ({ params, query, request, set }) => {
        const rawQuery = query as Record<string, unknown>;
        const secondsSpec = typeof rawQuery.seconds === "string" ? rawQuery.seconds : "";
        try {
            parseVideoSecondsSpec(secondsSpec, 20);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : "Invalid video seconds specification";
            return status(400, { message, code: "400" });
        }
        const body = await readVideoTransformBody(request, params.ref);
        if (!(body instanceof Uint8Array)) return body;

        const imageQuery: Record<string, unknown> = { ...rawQuery };
        delete imageQuery.seconds;
        delete imageQuery.second;
        delete imageQuery.video_thumbnail_second;
        delete imageQuery.vts;

        try {
            const sourceContentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() || "video/mp4";
            const accept = request.headers.get("accept") || undefined;
            const transformRequest = buildImageTransformRequest(imageQuery, "standard", accept);
            const res = await runVideoFramesTransform(body, sourceContentType, secondsSpec, transformRequest, accept, request.signal);
            if (res.status === 503) {
                set.headers["Retry-After"] = res.headers.get("retry-after") || "2";
                const message = await res.text();
                recordMediaTransformMetric({ kind: "video", outcome: "error", status: 503, durationMs: 0 });
                return status(503, { message: message || "Media processing queue saturated", code: "503" });
            }
            if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) {
                const message = await res.text();
                recordMediaTransformMetric({ kind: "video", outcome: "error", status: res.status, durationMs: 0 });
                return status(res.status, { message: message || "Video processing error", code: String(res.status) });
            }
            if (!res.ok) {
                await res.body?.cancel();
                return status(502, { message: "Video processing service unavailable", code: "502" });
            }
            set.headers["Content-Type"] = "application/json";
            set.headers["Cache-Control"] = "private, no-store";
            for (const hdr of ["x-video-duration", "x-video-width", "x-video-height"] as const) {
                const v = res.headers.get(hdr);
                if (v) set.headers[hdr] = v;
            }
            set.headers["X-Image-Engine"] = res.headers.get("x-image-engine") || "supacloud-image/rust";
            return new Response(res.body, { headers: set.headers as unknown as HeadersInit });
        } catch (error: unknown) {
            if (error instanceof ImageTransformRequestError) {
                return status(400, { message: error.message, code: "400" });
            }
            logger.error("Batch video frame extraction failed");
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
        const transformQuery = { ...query, width: query.width || 300, height: query.height || 300, smartcrop: true };
        return await serveNativeImageTransform(
            request,
            params.ref,
            params.bucket,
            params['*'],
            transformQuery,
            "smartcrop",
            set as { headers: Record<string, string> },
            "Smartcrop service unavailable",
        );
    })

    // Watermark: overlay text or image watermark
    // GET /v1/storage/:ref/transform/watermark/:bucket/*?text=ACME&font=sans&opacity=0.5
    .get('/:ref/transform/watermark/:bucket/*', { detail: { tags: ["storage"], summary: "Apply watermark to an image" } }, async ({ params, query, request, set }) => {
        const transformQuery = {
            ...query,
            text: query.text || 'SupaCloud',
            font: query.font || 'sans bold 14',
            opacity: query.opacity || 0.3,
            quality: query.quality || 85,
        };
        return await serveNativeImageTransform(
            request,
            params.ref,
            params.bucket,
            params['*'],
            transformQuery,
            "watermark",
            set as { headers: Record<string, string> },
            "Watermark service unavailable",
        );
    })

    // Blur: apply gaussian blur (useful for placeholder images / LQIP)
    // GET /v1/storage/:ref/transform/blur/:bucket/*?sigma=10&width=20
    .get('/:ref/transform/blur/:bucket/*', { detail: { tags: ["storage"], summary: "Apply gaussian blur to an image" } }, async ({ params, query, request, set }) => {
        const transformQuery = {
            ...query,
            sigma: query.sigma || 10,
            quality: query.quality || 60,
        };
        return await serveNativeImageTransform(
            request,
            params.ref,
            params.bucket,
            params['*'],
            transformQuery,
            "blur",
            set as { headers: Record<string, string> },
            "Blur service unavailable",
        );
    })

    // Image Info: extract metadata (dimensions, EXIF, color space) without downloading full image
    // GET /v1/storage/:ref/transform/info/:bucket/*
    .get('/:ref/transform/info/:bucket/*', { detail: { tags: ["storage"], summary: "Get image metadata and dimensions" } }, async ({ params, request, query, set }) => {
        const resolved = await resolveTransformAccessAndMeta(request, params.ref, params.bucket, params['*']);
        if ('error' in resolved) return resolved.error;
        const { normalizedPath, isPublic, info } = resolved;
        const cacheControl = isPublic ? PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL : "private, max-age=3600";
        const cacheableVersion = extractNativeCacheableVersion(info);
        const ifNoneMatch = request.headers.get("if-none-match") || undefined;

        if (cacheableVersion) {
            const infoKey = transformResultCache.buildKey([
                "native-image-info", params.ref, params.bucket, normalizedPath, cacheableVersion,
            ]);
            const infoEtag = `"supacloud-image-info-${infoKey.slice(0, 32)}"`;
            if (matchesIfNoneMatch(ifNoneMatch, infoEtag)) {
                const cached = transformResultCache.getImageInfo(infoKey);
                set.headers["ETag"] = infoEtag;
                set.headers["Cache-Control"] = cacheControl;
                set.headers["X-Image-Engine"] = cached?.imageEngine || "supacloud-image/rust";
                return new Response(null, { status: 304, headers: set.headers as unknown as HeadersInit });
            }
            const cached = transformResultCache.getImageInfo(infoKey);
            if (cached) {
                set.headers["Content-Type"] = "application/json";
                set.headers["Cache-Control"] = cacheControl;
                set.headers["ETag"] = cached.etag;
                set.headers["X-Image-Engine"] = cached.imageEngine;
                set.headers["X-SupaCloud-Transform-Cache"] = "HIT";
                return new Response(JSON.stringify(cached.info), { headers: set.headers as unknown as HeadersInit });
            }
        }

        const coalesceKey = transformResultCache.buildKey([
            "coalesce-native-image-info", params.ref, params.bucket, normalizedPath, cacheableVersion || "latest",
        ]);
        try {
            const outcome = await transformResultCache.coalesce(coalesceKey, async () => {
                const source = await loadTransformSource(params.ref, params.bucket, normalizedPath, info);
                if (!source) {
                    return { ok: false as const, statusCode: 404, message: "Object not found", code: "404" };
                }
                const { response: res } = await runImageTransformWithRequest(
                    query as Record<string, unknown>,
                    source,
                    "info",
                );
                if (!res.ok) {
                    const errText = await res.text();
                    if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) {
                        return {
                            ok: false as const,
                            statusCode: res.status,
                            message: errText || "Image info failed",
                            code: classifyPdfProcessingErrorCode(errText, res.status),
                        };
                    }
                    return { ok: false as const, statusCode: 502, message: "Image transform failed", code: "502" };
                }
                const payload = await res.json() as Record<string, unknown>;
                const imageEngine = res.headers.get("x-image-engine") || "supacloud-image/rust";
                const effectiveVersion = cacheableVersion || (source.version !== normalizedPath ? source.version : undefined);
                let infoEtag: string | undefined;
                let cacheStatus: "MISS" | "BYPASS" = "BYPASS";
                if (effectiveVersion) {
                    const infoKey = transformResultCache.buildKey([
                        "native-image-info", params.ref, params.bucket, normalizedPath, effectiveVersion,
                    ]);
                    infoEtag = `"supacloud-image-info-${infoKey.slice(0, 32)}"`;
                    transformResultCache.setImageInfo(infoKey, { info: payload, etag: infoEtag, imageEngine });
                    cacheStatus = "MISS";
                }
                return { ok: true as const, info: payload, etag: infoEtag, imageEngine, cacheStatus };
            });

            if (!outcome.ok) {
                return status(outcome.statusCode as 400 | 404 | 413 | 415 | 422 | 502, {
                    message: outcome.message,
                    code: outcome.code,
                });
            }
            set.headers["Content-Type"] = "application/json";
            set.headers["Cache-Control"] = cacheControl;
            if (outcome.etag) set.headers["ETag"] = outcome.etag;
            set.headers["X-Image-Engine"] = outcome.imageEngine;
            set.headers["X-SupaCloud-Transform-Cache"] = outcome.cacheStatus;
            return new Response(JSON.stringify(outcome.info), { headers: set.headers as unknown as HeadersInit });
        } catch (err: unknown) {
            if (err instanceof TransformSourceTooLargeError) return status(413, { message: "Image source too large", code: "413" });
            if (err instanceof ProjectStorageError) return status(err.statusCode, { message: err.message, code: err.code });
            if (err instanceof ImageTransformRequestError) {
                return status(400, { message: err.message, code: "400" });
            }
            return status(502, { message: 'Image info service unavailable', code: '502' });
        }
    })

    // Thumbnail: generate a small, fast thumbnail (great for file browsers / galleries)
    // GET /v1/storage/:ref/transform/thumbnail/:bucket/*?width=150
    .get('/:ref/transform/thumbnail/:bucket/*', { detail: { tags: ["storage"], summary: "Generate a thumbnail for an image" } }, async ({ params, query, request, set }) => {
        const transformQuery = {
            ...query,
            width: query.width || 150,
            quality: query.quality || 70,
        };
        return await serveNativeImageTransform(
            request,
            params.ref,
            params.bucket,
            params['*'],
            transformQuery,
            "thumbnail",
            set as { headers: Record<string, string> },
            "Thumbnail service unavailable",
        );
    })

    // Health check for the native image service
    .get('/image-transform/health', { detail: { tags: ["storage"], summary: "Check image transform service health" } }, async () => {
        try {
            const res = await checkImageTransformHealth();
            if (!res.ok) return { status: 'unhealthy', statusCode: res.status };
            const payload = await res.json().catch(() => ({})) as {
                engine?: string;
                capabilities?: Record<string, unknown>;
                features?: Record<string, unknown>;
                media?: Record<string, unknown>;
            };
            return {
                status: 'healthy',
                engine: payload.engine || 'supacloud-image/rust',
                ...(payload.capabilities ? { capabilities: payload.capabilities } : {}),
                ...(payload.features ? { features: payload.features } : {}),
                ...(payload.media ? { media: payload.media } : {}),
            };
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
