import { createHash } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, type FileHandle } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import {
    assertFrontendArchivePath,
    computeFrontendTreeSha256,
    FRONTEND_ARCHIVE_MAX_FILES,
    FRONTEND_BLOB_CONTENT_TYPE,
    FRONTEND_BLOB_PLAN_SCHEMA,
    validateFrontendManifestEntries,
    type FrontendBlobDescriptor,
    type FrontendManifestFileEntry,
} from "@supacloud/delivery/frontend-archive";
import type { HttpResult } from "../transports/http";

export const FRONTEND_BLOB_STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_SOURCE_BYTES = 256 * 1024 * 1024;
const RESPONSE_MAX_BYTES = 1024 * 1024;
const UPLOAD_REQUEST_TIMEOUT_MS = 10 * 60_000;
const MUTATION_RESPONSE_TIMEOUT_MS = 5_000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export interface FrontendBlobCapableHttp {
    get<T = unknown>(path: string, options?: { maxJsonBytes?: number }): Promise<HttpResult<T>>;
    post<T = unknown>(
        path: string,
        body?: unknown,
        options?: { maxJsonBytes?: number; timeoutMs?: number; responseTimeoutMs?: number },
    ): Promise<HttpResult<T>>;
    putBinary?<T = unknown>(
        path: string,
        body: { stream: ReadableStream<Uint8Array>; byteLength: number },
        options: {
            contentType: string;
            contentLength: number;
            contentSha256: string;
            maxJsonBytes: number;
            timeoutMs?: number;
            responseTimeoutMs?: number;
        },
    ): Promise<HttpResult<T>>;
}

export interface CollectedFrontendManifest {
    readonly root: string;
    readonly files: FrontendManifestFileEntry[];
    readonly blobPaths: ReadonlyMap<string, string>;
    readonly totalBytes: number;
    readonly fileCount: number;
    readonly treeSha256: string;
}

export interface ParsedBlobReleasePlan {
    readonly projectRef: string;
    readonly deploymentId: string;
    readonly treeSha256: string;
    readonly fileCount: number;
    readonly totalBytes: number;
    readonly missingBlobs: FrontendBlobDescriptor[];
    readonly existingReleaseId: string | null;
}

export type StageBlobReleaseOutcome =
    | { kind: "unsupported" }
    | { kind: "assembled"; response: HttpResult<unknown>; uploadedBlobs: number; reusedExistingRelease: boolean }
    | { kind: "failed"; status: number; transportError: boolean };

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.size === right.size
        && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function hashLocalRegularFile(
    absolutePath: string,
    scratch: Uint8Array,
): Promise<{ size: number; sha256: string }> {
    const handle = await open(absolutePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
        const before = await handle.stat({ bigint: true });
        if (!before.isFile()) {
            throw new Error(`Frontend output contains a non-regular file: ${absolutePath}`);
        }
        const size = Number(before.size);
        if (!Number.isSafeInteger(size) || size < 0) {
            throw new Error(`Frontend output file size is invalid: ${absolutePath}`);
        }
        const hash = createHash("sha256");
        let offset = 0;
        while (offset < size) {
            const requested = Math.min(scratch.byteLength, size - offset);
            const { bytesRead } = await handle.read(scratch, 0, requested, offset);
            if (bytesRead < 1) {
                throw new Error(`Frontend output file changed while it was hashed: ${absolutePath}`);
            }
            hash.update(scratch.subarray(0, bytesRead));
            offset += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        if (!sameFileIdentity(before, after)) {
            throw new Error(`Frontend output file identity changed while it was hashed: ${absolutePath}`);
        }
        return { size, sha256: hash.digest("hex") };
    } finally {
        await handle.close();
    }
}

/**
 * Stream-scans a static frontend output directory one file at a time using a
 * single 64 KiB scratch buffer so peak CLI memory is O(64 KiB) rather than
 * buffering the entire asset tree in RAM.
 */
export async function collectFrontendManifest(
    root: string,
    options: { maxSourceBytes?: number; requireIndexHtml?: boolean } = {},
): Promise<CollectedFrontendManifest> {
    const resolvedRoot = resolve(root);
    const maxSourceBytes = options.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES;
    const rootStat = await lstat(resolvedRoot).catch(() => null);
    if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
        throw new Error(`Frontend output directory does not exist or is not a regular directory: ${root}`);
    }

    const discoveredPaths: string[] = [];
    const visit = async (directory: string): Promise<void> => {
        const entries = [];
        for await (const entry of await opendir(directory)) entries.push(entry);
        entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
        for (const entry of entries) {
            const fullPath = join(directory, entry.name);
            const stats = await lstat(fullPath);
            if (stats.isSymbolicLink()) {
                throw new Error(`Frontend output cannot contain symbolic links: ${fullPath}`);
            }
            if (stats.isDirectory()) {
                await visit(fullPath);
            } else if (stats.isFile()) {
                discoveredPaths.push(fullPath);
                if (discoveredPaths.length > FRONTEND_ARCHIVE_MAX_FILES) {
                    throw new Error("Frontend manifest file count exceeds release limits");
                }
            } else {
                throw new Error(`Frontend output contains an unsupported file type: ${fullPath}`);
            }
        }
    };
    await visit(resolvedRoot);
    if (discoveredPaths.length === 0) {
        throw new Error(`Frontend output directory is empty: ${root}`);
    }

    const scratch = new Uint8Array(FRONTEND_BLOB_STREAM_CHUNK_BYTES);
    const rawEntries: FrontendManifestFileEntry[] = [];
    const blobPaths = new Map<string, string>();
    let totalBytes = 0;

    for (const fullPath of discoveredPaths) {
        const relativePath = relative(resolvedRoot, fullPath).split(sep).join("/");
        assertFrontendArchivePath(relativePath);
        const { size, sha256 } = await hashLocalRegularFile(fullPath, scratch);
        totalBytes += size;
        if (totalBytes > maxSourceBytes) {
            throw new Error(`Frontend output exceeds ${maxSourceBytes} bytes`);
        }
        rawEntries.push({ path: relativePath, sha256, size });
        if (!blobPaths.has(sha256)) {
            blobPaths.set(sha256, fullPath);
        }
    }

    const files = options.requireIndexHtml === true
        ? validateFrontendManifestEntries(rawEntries)
        : [...rawEntries].sort((left, right) => left.path.localeCompare(right.path));

    return {
        root: resolvedRoot,
        files,
        blobPaths,
        totalBytes,
        fileCount: files.length,
        treeSha256: computeFrontendTreeSha256(files),
    };
}

function exactKeys(candidate: Record<string, unknown>, keys: readonly string[]): boolean {
    const actual = Object.keys(candidate).sort();
    const expected = [...keys].sort();
    return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function parsePlanResponse(
    candidate: unknown,
    expected: {
        projectRef: string;
        deploymentId: string;
        manifest: CollectedFrontendManifest;
    },
): ParsedBlobReleasePlan | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const record = candidate as Record<string, unknown>;
    const keys = [
        "schema", "project_ref", "deployment_id", "tree_sha256",
        "file_count", "total_bytes", "missing_blobs", "existing_release_id",
    ] as const;
    if (!exactKeys(record, keys)
        || record.schema !== FRONTEND_BLOB_PLAN_SCHEMA
        || record.project_ref !== expected.projectRef
        || record.deployment_id !== expected.deploymentId
        || record.tree_sha256 !== expected.manifest.treeSha256
        || record.file_count !== expected.manifest.fileCount
        || record.total_bytes !== expected.manifest.totalBytes
        || !Array.isArray(record.missing_blobs)) {
        return null;
    }
    const existingReleaseId = record.existing_release_id === null
        ? null
        : typeof record.existing_release_id === "string" && SHA256_PATTERN.test(record.existing_release_id)
            ? record.existing_release_id
            : undefined;
    if (existingReleaseId === undefined) return null;

    const expectedSizes = new Map<string, number>();
    for (const file of expected.manifest.files) {
        expectedSizes.set(file.sha256, file.size);
    }

    const seenMissing = new Set<string>();
    const missingBlobs: FrontendBlobDescriptor[] = [];
    for (const item of record.missing_blobs) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return null;
        const blobRecord = item as Record<string, unknown>;
        if (!exactKeys(blobRecord, ["sha256", "size"])
            || typeof blobRecord.sha256 !== "string"
            || !SHA256_PATTERN.test(blobRecord.sha256)
            || !Number.isSafeInteger(blobRecord.size)
            || seenMissing.has(blobRecord.sha256)) {
            return null;
        }
        const expectedSize = expectedSizes.get(blobRecord.sha256);
        if (expectedSize === undefined || expectedSize !== Number(blobRecord.size)) {
            return null;
        }
        seenMissing.add(blobRecord.sha256);
        missingBlobs.push({ sha256: blobRecord.sha256, size: Number(blobRecord.size) });
    }
    if (existingReleaseId !== null && missingBlobs.length > 0) {
        return null;
    }
    return {
        projectRef: expected.projectRef,
        deploymentId: expected.deploymentId,
        treeSha256: expected.manifest.treeSha256,
        fileCount: expected.manifest.fileCount,
        totalBytes: expected.manifest.totalBytes,
        missingBlobs,
        existingReleaseId,
    };
}

function validBlobCommitReceipt(
    candidate: unknown,
    expected: { projectRef: string; deploymentId: string; sha256: string; size: number },
): boolean {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    const record = candidate as Record<string, unknown>;
    if (!exactKeys(record, ["project_ref", "deployment_id", "blob", "created"])
        || record.project_ref !== expected.projectRef
        || record.deployment_id !== expected.deploymentId
        || typeof record.created !== "boolean"
        || !record.blob || typeof record.blob !== "object" || Array.isArray(record.blob)) {
        return false;
    }
    const blob = record.blob as Record<string, unknown>;
    return exactKeys(blob, ["sha256", "size_bytes"])
        && blob.sha256 === expected.sha256
        && blob.size_bytes === expected.size;
}

async function openStreamingBlobBody(
    filePath: string,
    expectedSha256: string,
    expectedSize: number,
): Promise<{
    stream: ReadableStream<Uint8Array>;
    byteLength: number;
    close: () => Promise<void>;
}> {
    const handle: FileHandle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    let closed = false;
    const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        await handle.close().catch(() => undefined);
    };

    try {
        const before = await handle.stat({ bigint: true });
        if (!before.isFile() || Number(before.size) !== expectedSize) {
            throw new Error(`Frontend blob changed before upload: ${filePath}`);
        }
        if (expectedSize === 0) {
            const emptyHash = createHash("sha256").digest("hex");
            if (emptyHash !== expectedSha256) {
                throw new Error(`Frontend empty blob digest mismatch: ${filePath}`);
            }
            const after = await handle.stat({ bigint: true });
            if (!sameFileIdentity(before, after)) {
                throw new Error(`Frontend blob identity changed before upload: ${filePath}`);
            }
            await close();
            return {
                stream: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.close();
                    },
                }),
                byteLength: 0,
                close,
            };
        }

        const hash = createHash("sha256");
        let offset = 0;
        const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    if (offset === expectedSize) {
                        const after = await handle.stat({ bigint: true });
                        if (!sameFileIdentity(before, after) || hash.digest("hex") !== expectedSha256) {
                            throw new Error(`Frontend blob changed while it was uploaded: ${filePath}`);
                        }
                        await close();
                        controller.close();
                        return;
                    }
                    const length = Math.min(FRONTEND_BLOB_STREAM_CHUNK_BYTES, expectedSize - offset);
                    const chunk = new Uint8Array(length);
                    const { bytesRead } = await handle.read(chunk, 0, length, offset);
                    if (bytesRead < 1) {
                        throw new Error(`Frontend blob truncated while it was uploaded: ${filePath}`);
                    }
                    const slice = bytesRead === length ? chunk : chunk.subarray(0, bytesRead);
                    hash.update(slice);
                    offset += bytesRead;
                    controller.enqueue(slice);
                } catch (error: unknown) {
                    await close();
                    controller.error(error);
                }
            },
            async cancel() {
                await close();
            },
        });

        return { stream, byteLength: expectedSize, close };
    } catch (error: unknown) {
        await close();
        throw error;
    }
}

export interface BlobProtocolEndpoints {
    planPath: string;
    blobPath: (blobSha256: string) => string;
    assemblePath: string;
}

export function frontendReleaseBlobEndpoints(projectRef: string, deploymentId: string): BlobProtocolEndpoints {
    const base = `/v1/projects/${encodeURIComponent(projectRef)}/frontend/deployments/${encodeURIComponent(deploymentId)}/releases`;
    return {
        planPath: `${base}/plan`,
        blobPath: (blobSha256: string) => `${base}/blobs/${blobSha256}`,
        assemblePath: `${base}/assemble`,
    };
}

export function projectWebReleaseBlobEndpoints(
    projectRef: string,
    environmentId: string,
    deploymentId: string,
): BlobProtocolEndpoints {
    const base = `/v1/projects/${encodeURIComponent(projectRef)}/environments/${encodeURIComponent(environmentId)}/deployments/web-release`;
    const query = `deployment_id=${encodeURIComponent(deploymentId)}`;
    return {
        planPath: `${base}/plan?${query}`,
        blobPath: (blobSha256: string) => `${base}/blobs/${blobSha256}?${query}`,
        assemblePath: `${base}/assemble?${query}`,
    };
}

function isCapabilityUnsupportedStatus(status: number, transportError?: boolean): boolean {
    if (transportError) return false;
    return status === 404 || status === 405 || status === 501;
}

/**
 * Capability-probed Slice 3 per-file asset upload:
 * 1. Validates local manifest (`index.html` + path safety).
 * 2. Calls `POST .../plan` (returns `{ kind: "unsupported" }` on 404/405/501 or when `http.putBinary` is absent).
 * 3. Streams only `missing_blobs` one at a time in 64 KiB chunks (`PUT .../blobs/:sha256`).
 * 4. Calls `POST .../assemble` to expose the verified immutable `release_id`.
 */
export async function tryStageFrontendReleaseViaBlobs(input: {
    http: FrontendBlobCapableHttp;
    projectRef: string;
    deploymentId: string;
    manifest: CollectedFrontendManifest;
    endpoints: BlobProtocolEndpoints;
}): Promise<StageBlobReleaseOutcome> {
    if (typeof input.http.putBinary !== "function") {
        return { kind: "unsupported" };
    }
    const validatedFiles = validateFrontendManifestEntries(input.manifest.files);
    const normalizedManifest: CollectedFrontendManifest = {
        ...input.manifest,
        files: validatedFiles,
    };

    const planRes = await input.http.post(
        input.endpoints.planPath,
        { files: validatedFiles },
        {
            maxJsonBytes: RESPONSE_MAX_BYTES,
            timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
            responseTimeoutMs: MUTATION_RESPONSE_TIMEOUT_MS,
        },
    );
    if (!planRes.ok) {
        if (isCapabilityUnsupportedStatus(planRes.status, planRes.transportError)) {
            return { kind: "unsupported" };
        }
        return { kind: "failed", status: planRes.status, transportError: planRes.transportError === true };
    }
    const plan = parsePlanResponse(planRes.data, {
        projectRef: input.projectRef,
        deploymentId: input.deploymentId,
        manifest: normalizedManifest,
    });
    if (!plan) {
        return { kind: "failed", status: planRes.status, transportError: false };
    }

    let uploadedBlobs = 0;
    for (const missing of plan.missingBlobs) {
        const localFilePath = normalizedManifest.blobPaths.get(missing.sha256);
        if (!localFilePath) {
            throw new Error(`Missing local file for manifest blob ${missing.sha256}`);
        }
        const body = await openStreamingBlobBody(localFilePath, missing.sha256, missing.size);
        let putRes: HttpResult<unknown>;
        try {
            putRes = await input.http.putBinary(
                input.endpoints.blobPath(missing.sha256),
                { stream: body.stream, byteLength: body.byteLength },
                {
                    contentType: FRONTEND_BLOB_CONTENT_TYPE,
                    contentLength: missing.size,
                    contentSha256: missing.sha256,
                    maxJsonBytes: RESPONSE_MAX_BYTES,
                    timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
                    responseTimeoutMs: MUTATION_RESPONSE_TIMEOUT_MS,
                },
            );
        } finally {
            await body.close();
        }
        if (!putRes.ok || (putRes.status !== 200 && putRes.status !== 201)
            || !validBlobCommitReceipt(putRes.data, {
                projectRef: input.projectRef,
                deploymentId: input.deploymentId,
                sha256: missing.sha256,
                size: missing.size,
            })) {
            return { kind: "failed", status: putRes.status, transportError: putRes.transportError === true };
        }
        uploadedBlobs += 1;
    }

    const assembleRes = await input.http.post(
        input.endpoints.assemblePath,
        { files: validatedFiles },
        {
            maxJsonBytes: RESPONSE_MAX_BYTES,
            timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
            responseTimeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
        },
    );
    if (!assembleRes.ok || (assembleRes.status !== 200 && assembleRes.status !== 201)) {
        return { kind: "failed", status: assembleRes.status, transportError: assembleRes.transportError === true };
    }
    return {
        kind: "assembled",
        response: assembleRes,
        uploadedBlobs,
        reusedExistingRelease: plan.existingReleaseId !== null,
    };
}
