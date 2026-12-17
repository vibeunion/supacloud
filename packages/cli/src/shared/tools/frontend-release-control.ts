import { createHash } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import {
    FRONTEND_ARCHIVE_CONTENT_TYPE, FRONTEND_ARCHIVE_FORMAT, FRONTEND_ARCHIVE_RELEASE_SCHEMA,
    FRONTEND_RELEASE_PRUNE_MAX_KEEP, FRONTEND_RELEASE_PRUNE_SCHEMA,
} from "@supacloud/delivery/frontend-archive";
import type { HttpResult } from "../transports/http";
import { DEPLOYMENT_UPGRADE } from "../deployment-upgrade";
import { safeMutationStatus } from "../mutation-protocol";
import {
    frontendReleaseBlobEndpoints,
    projectWebReleaseBlobEndpoints,
    tryStageFrontendReleaseViaBlobs,
    type CollectedFrontendManifest,
} from "./frontend-release-blobs";

const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,20}$/u;
const DEPLOYMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const RELEASE_ID_PATTERN = /^[0-9a-f]{64}$/u;
const MUTATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const ARCHIVE_MAX_BYTES = 100 * 1024 * 1024;
const ARCHIVE_CHUNK_BYTES = 64 * 1024;
const RESPONSE_MAX_BYTES = 1024 * 1024;
const LIVE_RESPONSE_MAX_BYTES = 1024 * 1024;
const LIVE_CHECK_TIMEOUT_MS = 10_000;
const UPLOAD_REQUEST_TIMEOUT_MS = 10 * 60_000;
const MUTATION_RESPONSE_TIMEOUT_MS = 5_000;
const RELEASE_LIST_LIMIT_MAX = 100;

type ToolResponse = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

export interface FrontendReleaseHttp {
    get<T = unknown>(path: string, options?: { maxJsonBytes?: number }): Promise<HttpResult<T>>;
    post<T = unknown>(
        path: string,
        body?: unknown,
        options?: { maxJsonBytes?: number; timeoutMs?: number; responseTimeoutMs?: number },
    ): Promise<HttpResult<T>>;
    postBinary<T = unknown>(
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

export type FrontendReleaseUploadSource =
    | string
    | (() => Promise<{ archivePath: string; cleanup(): Promise<void> }>)
    | {
        manifest: CollectedFrontendManifest;
        createArchive: () => Promise<{ archivePath: string; cleanup(): Promise<void> }>;
    };

export interface FrontendReleaseRecord {
    project_ref: string;
    deployment_id: string;
    release_id: string;
    sha256: string;
    tree_sha256: string;
    size_bytes: number;
    file_count: number;
    created_at: string;
    kind: "prebuilt_static";
    archive_format: typeof FRONTEND_ARCHIVE_FORMAT;
}

interface FrontendReleaseInventory {
    project_ref: string;
    deployment_id: string;
    active_release_id: string | null;
    active_activation_id: string | null;
    releases: FrontendReleaseRecord[];
    next_cursor: string | null;
}

interface FrontendBlobGcReceipt {
    schema: "supacloud.frontend-blob-gc.v1";
    project_ref: string;
    deployment_id: string;
    retained_blobs: number;
    deleted_blobs: number;
    freed_bytes: number;
}

export interface FrontendReleasePruneReceipt {
    schema: typeof FRONTEND_RELEASE_PRUNE_SCHEMA;
    project_ref: string;
    deployment_id: string;
    dry_run: boolean;
    keep: number;
    active_release_id: string | null;
    protected_release_ids: string[];
    retained_release_ids: string[];
    candidate_release_ids: string[];
    pruned_release_ids: string[];
    pruned_count: number;
    blob_gc: FrontendBlobGcReceipt | null;
    reclaimable_bytes: number;
    freed_bytes: number;
}

type ActiveReleaseSnapshot =
    | { inventory: FrontendReleaseInventory }
    | { failure: ToolResponse; status: number };

interface LocalArchive {
    handle: FileHandle;
    sizeBytes: number;
    sha256: string;
}

function toolResponse(payload: object): ToolResponse {
    return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function releaseFailure(
    operation: string,
    code: "HTTP_ERROR" | "INVALID_RESPONSE" | "OUTCOME_UNKNOWN" | "STALE_AUTHORITY" | "NO_ACTIVE_RELEASE"
        | "NO_PREVIOUS_RELEASE" | "PREVIOUS_RELEASE_UNSUPPORTED",
    status: number | null,
): ToolResponse {
    return {
        isError: true,
        content: [{
            type: "text",
            text: JSON.stringify({ ok: false, operation, error: { code, http_status: status } }),
        }],
    };
}

function exactKeys(candidate: Record<string, unknown>, keys: readonly string[]): boolean {
    const actual = Object.keys(candidate).sort();
    const expected = [...keys].sort();
    return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function releaseRecord(candidate: unknown): FrontendReleaseRecord | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const record = candidate as Record<string, unknown>;
    const keys = [
        "schema", "project_ref", "deployment_id", "release_id", "sha256", "tree_sha256",
        "size_bytes", "file_count", "created_at", "kind", "archive_format",
    ] as const;
    if (!exactKeys(record, keys) || record.schema !== FRONTEND_ARCHIVE_RELEASE_SCHEMA
        || record.archive_format !== FRONTEND_ARCHIVE_FORMAT
        || typeof record.project_ref !== "string" || !PROJECT_REF_PATTERN.test(record.project_ref)
        || typeof record.deployment_id !== "string" || !DEPLOYMENT_ID_PATTERN.test(record.deployment_id)
        || typeof record.release_id !== "string" || !RELEASE_ID_PATTERN.test(record.release_id)
        || record.sha256 !== record.release_id || typeof record.tree_sha256 !== "string"
        || !RELEASE_ID_PATTERN.test(record.tree_sha256) || !Number.isSafeInteger(record.size_bytes)
        || Number(record.size_bytes) < 1 || !Number.isSafeInteger(record.file_count)
        || Number(record.file_count) < 1 || !canonicalTimestamp(record.created_at)
        || record.kind !== "prebuilt_static") return null;
    return {
        project_ref: record.project_ref,
        deployment_id: record.deployment_id,
        release_id: record.release_id,
        sha256: record.release_id,
        tree_sha256: record.tree_sha256,
        size_bytes: Number(record.size_bytes),
        file_count: Number(record.file_count),
        created_at: record.created_at,
        kind: "prebuilt_static",
        archive_format: FRONTEND_ARCHIVE_FORMAT,
    };
}

function releaseEnvelope(candidate: unknown, expected: {
    projectRef: string;
    deploymentId: string;
    releaseId?: string;
    expectedTreeSha256?: string;
}): FrontendReleaseRecord | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const envelope = candidate as Record<string, unknown>;
    const release = exactKeys(envelope, ["project_ref", "deployment_id", "release"])
        ? releaseRecord(envelope.release)
        : null;
    if (!release || envelope.project_ref !== expected.projectRef
        || envelope.deployment_id !== expected.deploymentId
        || release.project_ref !== expected.projectRef
        || release.deployment_id !== expected.deploymentId
        || (expected.releaseId !== undefined && release.release_id !== expected.releaseId)
        || (expected.expectedTreeSha256 !== undefined && release.tree_sha256 !== expected.expectedTreeSha256)) return null;
    return release;
}

function canonicalTimestamp(candidate: unknown): candidate is string {
    if (typeof candidate !== "string" || !TIMESTAMP_PATTERN.test(candidate)) return false;
    const milliseconds = Date.parse(candidate);
    return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === candidate;
}

function nullableIdentity(candidate: unknown, pattern: RegExp): string | null | undefined {
    if (candidate === null) return null;
    return typeof candidate === "string" && pattern.test(candidate) ? candidate : undefined;
}

function releaseIdentityList(candidate: unknown): string[] | null {
    if (!Array.isArray(candidate)) return null;
    if (candidate.some((value) => typeof value !== "string" || !RELEASE_ID_PATTERN.test(value))) return null;
    const ids = candidate as string[];
    return new Set(ids).size === ids.length ? [...ids] : null;
}

function blobGcReceipt(
    candidate: unknown,
    expected: { projectRef: string; deploymentId: string },
): FrontendBlobGcReceipt | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const record = candidate as Record<string, unknown>;
    const keys = [
        "schema", "project_ref", "deployment_id", "retained_blobs", "deleted_blobs", "freed_bytes",
    ] as const;
    if (!exactKeys(record, keys) || record.schema !== "supacloud.frontend-blob-gc.v1"
        || record.project_ref !== expected.projectRef || record.deployment_id !== expected.deploymentId
        || !Number.isSafeInteger(record.retained_blobs) || Number(record.retained_blobs) < 0
        || !Number.isSafeInteger(record.deleted_blobs) || Number(record.deleted_blobs) < 0
        || !Number.isSafeInteger(record.freed_bytes) || Number(record.freed_bytes) < 0) return null;
    return {
        schema: "supacloud.frontend-blob-gc.v1",
        project_ref: expected.projectRef,
        deployment_id: expected.deploymentId,
        retained_blobs: Number(record.retained_blobs),
        deleted_blobs: Number(record.deleted_blobs),
        freed_bytes: Number(record.freed_bytes),
    };
}

function pruneReceipt(
    candidate: unknown,
    expected: { projectRef: string; deploymentId: string; keep: number; dryRun: boolean },
): FrontendReleasePruneReceipt | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const record = candidate as Record<string, unknown>;
    const keys = [
        "schema", "project_ref", "deployment_id", "dry_run", "keep", "active_release_id",
        "protected_release_ids", "retained_release_ids", "candidate_release_ids",
        "pruned_release_ids", "pruned_count", "blob_gc", "reclaimable_bytes", "freed_bytes",
    ] as const;
    const activeReleaseId = nullableIdentity(record.active_release_id, RELEASE_ID_PATTERN);
    const protectedIds = releaseIdentityList(record.protected_release_ids);
    const retainedIds = releaseIdentityList(record.retained_release_ids);
    const candidateIds = releaseIdentityList(record.candidate_release_ids);
    const prunedIds = releaseIdentityList(record.pruned_release_ids);
    const blobGc = expected.dryRun
        ? (record.blob_gc === null ? null : undefined)
        : blobGcReceipt(record.blob_gc, expected);
    if (!exactKeys(record, keys) || record.schema !== FRONTEND_RELEASE_PRUNE_SCHEMA
        || record.project_ref !== expected.projectRef || record.deployment_id !== expected.deploymentId
        || record.dry_run !== expected.dryRun || record.keep !== expected.keep
        || activeReleaseId === undefined || protectedIds === null || retainedIds === null
        || candidateIds === null || prunedIds === null || blobGc === undefined
        || (!expected.dryRun && blobGc === null)
        || !Number.isSafeInteger(record.pruned_count) || Number(record.pruned_count) !== prunedIds.length
        || !Number.isSafeInteger(record.reclaimable_bytes) || Number(record.reclaimable_bytes) < 0
        || !Number.isSafeInteger(record.freed_bytes) || Number(record.freed_bytes) < 0) return null;
    if (retainedIds.some((id) => candidateIds.includes(id))
        || prunedIds.some((id) => !candidateIds.includes(id))
        || (expected.dryRun && (prunedIds.length > 0 || Number(record.freed_bytes) !== 0))) return null;
    return {
        schema: FRONTEND_RELEASE_PRUNE_SCHEMA,
        project_ref: expected.projectRef,
        deployment_id: expected.deploymentId,
        dry_run: expected.dryRun,
        keep: expected.keep,
        active_release_id: activeReleaseId,
        protected_release_ids: protectedIds,
        retained_release_ids: retainedIds,
        candidate_release_ids: candidateIds,
        pruned_release_ids: prunedIds,
        pruned_count: prunedIds.length,
        blob_gc: blobGc,
        reclaimable_bytes: Number(record.reclaimable_bytes),
        freed_bytes: Number(record.freed_bytes),
    };
}

function releaseInventory(
    candidate: unknown,
    expected?: { projectRef: string; deploymentId: string },
): FrontendReleaseInventory | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const record = candidate as Record<string, unknown>;
    const keys = [
        "project_ref", "deployment_id", "active_release_id", "active_activation_id",
        "releases", "next_cursor",
    ] as const;
    if (!exactKeys(record, keys) || typeof record.project_ref !== "string"
        || !PROJECT_REF_PATTERN.test(record.project_ref) || typeof record.deployment_id !== "string"
        || !DEPLOYMENT_ID_PATTERN.test(record.deployment_id) || !Array.isArray(record.releases)) return null;
    const activeReleaseId = nullableIdentity(record.active_release_id, RELEASE_ID_PATTERN);
    const activeActivationId = nullableIdentity(record.active_activation_id, MUTATION_ID_PATTERN);
    const nextCursor = nullableIdentity(record.next_cursor, RELEASE_ID_PATTERN);
    const releases = record.releases.map(releaseRecord);
    if (activeReleaseId === undefined || activeActivationId === undefined || nextCursor === undefined
        || (activeReleaseId === null) !== (activeActivationId === null)
        || releases.some((release) => release === null)) return null;
    const verified = releases as FrontendReleaseRecord[];
    if (new Set(verified.map((release) => release.release_id)).size !== verified.length
        || verified.some((release) => release.project_ref !== record.project_ref
            || release.deployment_id !== record.deployment_id)
        || (expected && (record.project_ref !== expected.projectRef
            || record.deployment_id !== expected.deploymentId))) return null;
    return {
        project_ref: record.project_ref,
        deployment_id: record.deployment_id,
        active_release_id: activeReleaseId,
        active_activation_id: activeActivationId,
        releases: verified,
        next_cursor: nextCursor,
    };
}

function deploymentEndpoint(projectRef: string, deploymentId: string): string {
    if (!PROJECT_REF_PATTERN.test(projectRef)) throw new Error("'ref' is invalid for frontend releases");
    if (!DEPLOYMENT_ID_PATTERN.test(deploymentId)) throw new Error("'id' is invalid for frontend releases");
    return `/v1/projects/${encodeURIComponent(projectRef)}/frontend/deployments/${encodeURIComponent(deploymentId)}`;
}

function releaseEndpoint(projectRef: string, deploymentId: string): string {
    return `${deploymentEndpoint(projectRef, deploymentId)}/releases`;
}

function releasePath(projectRef: string, deploymentId: string, releaseId: string): string {
    if (!RELEASE_ID_PATTERN.test(releaseId)) throw new Error("'release_id' must be a SHA-256 digest");
    return `${releaseEndpoint(projectRef, deploymentId)}/${releaseId}`;
}

function sameArchiveIdentity(left: BigIntStats, right: BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.size === right.size
        && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function archiveSha256(handle: FileHandle, sizeBytes: number): Promise<string> {
    const hash = createHash("sha256");
    const chunk = new Uint8Array(Math.min(sizeBytes, ARCHIVE_CHUNK_BYTES));
    for (let offset: number = 0; offset < sizeBytes;) {
        const requested = Math.min(chunk.byteLength, sizeBytes - offset);
        const { bytesRead } = await handle.read(chunk, 0, requested, offset);
        if (bytesRead < 1) throw new Error("Frontend release archive changed while it was hashed");
        hash.update(chunk.subarray(0, bytesRead));
        offset += bytesRead;
    }
    return hash.digest("hex");
}

async function verifiedArchive(path: string): Promise<LocalArchive> {
    const archivePath = resolve(path);
    const handle = await open(archivePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
        const before = await handle.stat({ bigint: true });
        const sizeBytes = Number(before.size);
        if (!before.isFile() || sizeBytes < 1 || sizeBytes > ARCHIVE_MAX_BYTES) {
            throw new Error(`Frontend release archive must be a 1-${ARCHIVE_MAX_BYTES} byte regular file`);
        }
        const sha256 = await archiveSha256(handle, sizeBytes);
        const after = await handle.stat({ bigint: true });
        if (!sameArchiveIdentity(before, after)) {
            throw new Error("Frontend release archive identity changed while it was hashed");
        }
        return { handle, sizeBytes, sha256 };
    } catch (error: unknown) {
        await handle.close();
        throw error;
    }
}

function archiveStream(archive: LocalArchive): ReadableStream<Uint8Array> {
    let offset: number = 0;
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            if (offset === archive.sizeBytes) {
                controller.close();
                return;
            }
            const length = Math.min(ARCHIVE_CHUNK_BYTES, archive.sizeBytes - offset);
            const chunk = new Uint8Array(length);
            const { bytesRead } = await archive.handle.read(chunk, 0, length, offset);
            if (bytesRead < 1) throw new Error("Frontend release archive changed while it was uploaded");
            offset += bytesRead;
            controller.enqueue(bytesRead === length ? chunk : chunk.subarray(0, bytesRead));
        },
    });
}

function releaseReadFailure(operation: string, response: HttpResult<unknown>): ToolResponse {
    return releaseFailure(operation, response.ok ? "INVALID_RESPONSE" : "HTTP_ERROR", response.status);
}

export async function listFrontendReleases(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
    cursor?: string,
    limit = 50,
): Promise<ToolResponse> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > RELEASE_LIST_LIMIT_MAX) {
        throw new Error("'limit' must be 1-100");
    }
    if (cursor !== undefined && !RELEASE_ID_PATTERN.test(cursor)) throw new Error("'cursor' is invalid");
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    const response = await http.get(`${releaseEndpoint(projectRef, deploymentId)}?${query}`, {
        maxJsonBytes: RESPONSE_MAX_BYTES,
    });
    const inventory = response.ok ? releaseInventory(response.data, { projectRef, deploymentId }) : null;
    if (!inventory || inventory.releases.length > limit) {
        return releaseReadFailure("frontend.list_releases", response);
    }
    return toolResponse(inventory);
}

export async function pruneFrontendReleases(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
    keep: number,
    apply = false,
): Promise<ToolResponse> {
    if (!Number.isSafeInteger(keep) || keep < 1 || keep > FRONTEND_RELEASE_PRUNE_MAX_KEEP) {
        throw new Error(`'keep' must be an integer between 1 and ${FRONTEND_RELEASE_PRUNE_MAX_KEEP}`);
    }
    const dryRun = apply !== true;
    const response = await http.post(`${releaseEndpoint(projectRef, deploymentId)}/prune`, {
        keep,
        dry_run: dryRun,
    }, {
        maxJsonBytes: RESPONSE_MAX_BYTES,
        timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
        responseTimeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
    });
    if (!response.ok || response.status !== 200) {
        if (response.status >= 400 && response.status < 500 && response.status !== 408
            && !response.transportError) {
            return releaseFailure("frontend.prune_releases", "HTTP_ERROR", response.status);
        }
        return releaseFailure("frontend.prune_releases", "OUTCOME_UNKNOWN", response.status);
    }
    const receipt = pruneReceipt(response.data, { projectRef, deploymentId, keep, dryRun });
    if (!receipt) {
        return releaseFailure("frontend.prune_releases", "INVALID_RESPONSE", response.status);
    }
    return toolResponse(receipt);
}

export async function getFrontendRelease(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
    releaseId: string,
): Promise<ToolResponse> {
    const response = await http.get(releasePath(projectRef, deploymentId, releaseId), {
        maxJsonBytes: RESPONSE_MAX_BYTES,
    });
    const release = response.ok && response.status === 200
        ? releaseEnvelope(response.data, { projectRef, deploymentId, releaseId })
        : null;
    if (!release) {
        return releaseReadFailure("frontend.get_release", response);
    }
    return toolResponse({ project_ref: projectRef, deployment_id: deploymentId, release });
}

export async function uploadFrontendRelease(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
    archivePath: string,
): Promise<ToolResponse> {
    return uploadFrontendReleaseWithReadback(http, projectRef, deploymentId, archivePath, true);
}

async function uploadFrontendReleaseWithReadback(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
    archivePath: string,
    verifyReadback: boolean,
): Promise<ToolResponse> {
    const endpoint = releaseEndpoint(projectRef, deploymentId);
    const archive = await verifiedArchive(archivePath);
    let response: HttpResult<unknown>;
    try {
        response = await http.postBinary(endpoint, {
            stream: archiveStream(archive),
            byteLength: archive.sizeBytes,
        }, {
            contentType: FRONTEND_ARCHIVE_CONTENT_TYPE,
            contentLength: archive.sizeBytes,
            contentSha256: archive.sha256,
            maxJsonBytes: RESPONSE_MAX_BYTES,
            timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
            responseTimeoutMs: MUTATION_RESPONSE_TIMEOUT_MS,
        });
    } finally {
        await archive.handle.close();
    }
    const release = response.ok && (response.status === 200 || response.status === 201)
        ? releaseEnvelope(response.data, { projectRef, deploymentId, releaseId: archive.sha256 })
        : null;
    if (!release) {
        if (response.status >= 400 && response.status < 500 && response.status !== 408
            && !response.transportError) {
            return releaseFailure("frontend.upload_release", "HTTP_ERROR", response.status);
        }
        return uploadReadback(http, projectRef, deploymentId, archive.sha256, response.status);
    }
    // Normal deploy verifies this artifact again during activation and its final active snapshot.
    if (!verifyReadback) return toolResponse({ project_ref: projectRef, deployment_id: deploymentId, release });
    const readback = await http.get(`${endpoint}/${release.release_id}`, { maxJsonBytes: RESPONSE_MAX_BYTES });
    const verified = readback.ok
        ? releaseEnvelope(readback.data, { projectRef, deploymentId, releaseId: release.release_id })
        : null;
    if (!verified || verified.tree_sha256 !== release.tree_sha256) {
        return releaseFailure("frontend.upload_release", "OUTCOME_UNKNOWN", readback.status);
    }
    return toolResponse({ project_ref: projectRef, deployment_id: deploymentId, release: verified });
}

export async function uploadProjectWebRelease(
    http: FrontendReleaseHttp,
    projectRef: string,
    environmentId: string,
    deploymentId: string,
    archivePath: string,
): Promise<ToolResponse> {
    const endpoint = `/v1/projects/${encodeURIComponent(projectRef)}/environments/${encodeURIComponent(environmentId)}/deployments/web-release?deployment_id=${encodeURIComponent(deploymentId)}`;
    const archive = await verifiedArchive(archivePath);
    const successPayload = (value: Record<string, unknown> | null): ToolResponse | null => {
        const release = value ? releaseRecord(value.release) : null;
        if (!value || value.ok !== true || value.project_ref !== projectRef
            || value.environment_id !== environmentId || value.deployment_id !== deploymentId
            || value.release_id !== archive.sha256 || release?.release_id !== archive.sha256
            || release.tree_sha256.length !== 64) return null;
        return toolResponse({
            project_ref: projectRef,
            environment_id: environmentId,
            deployment_id: deploymentId,
            release_id: archive.sha256,
            release,
        });
    };
    try {
        const response = await http.postBinary(endpoint, {
            stream: archiveStream(archive),
            byteLength: archive.sizeBytes,
        }, {
            contentType: FRONTEND_ARCHIVE_CONTENT_TYPE,
            contentLength: archive.sizeBytes,
            contentSha256: archive.sha256,
            maxJsonBytes: RESPONSE_MAX_BYTES,
            timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
            responseTimeoutMs: MUTATION_RESPONSE_TIMEOUT_MS,
        });
        const value = response.data && typeof response.data === "object" && !Array.isArray(response.data)
            ? response.data as Record<string, unknown> : null;
        if (response.ok && response.status === 201) {
            const success = successPayload(value);
            if (success) return success;
        }
        if (response.transportError || response.responseReadError || response.status >= 500 || response.status === 202) {
            const readback = await getFrontendRelease(http, projectRef, deploymentId, archive.sha256);
            if (!readback.isError) {
                const readbackValue = JSON.parse(readback.content[0]?.text ?? "{}") as Record<string, unknown>;
                const release = readbackValue.release;
                if (release && typeof release === "object" && !Array.isArray(release)
                    && (release as Record<string, unknown>).release_id === archive.sha256) {
                    return toolResponse({
                        project_ref: projectRef,
                        environment_id: environmentId,
                        deployment_id: deploymentId,
                        release_id: archive.sha256,
                        release,
                    });
                }
            }
        }
        return releaseFailure(
            "frontend.upload_project_web_release",
            response.status >= 400 && response.status < 500 && !response.transportError
                ? "HTTP_ERROR" : "OUTCOME_UNKNOWN",
            response.status,
        );
    } finally {
        await archive.handle.close();
    }
}

export async function uploadProjectWebReleaseFromDirectory(
    http: FrontendReleaseHttp,
    projectRef: string,
    environmentId: string,
    deploymentId: string,
    source: {
        manifest: CollectedFrontendManifest;
        createArchive: () => Promise<{ archivePath: string; cleanup(): Promise<void> }>;
    },
): Promise<ToolResponse> {
    const staged = await tryStageFrontendReleaseViaBlobs({
        http,
        projectRef,
        deploymentId,
        manifest: source.manifest,
        endpoints: projectWebReleaseBlobEndpoints(projectRef, environmentId, deploymentId),
    });
    if (staged.kind === "assembled") {
        const value = staged.response.data && typeof staged.response.data === "object" && !Array.isArray(staged.response.data)
            ? staged.response.data as Record<string, unknown>
            : null;
        const release = value ? releaseRecord(value.release) : null;
        if (!value || value.ok !== true || value.project_ref !== projectRef
            || value.environment_id !== environmentId || value.deployment_id !== deploymentId
            || !release || value.release_id !== release.release_id
            || release.tree_sha256 !== source.manifest.treeSha256) {
            return releaseFailure("frontend.upload_project_web_release", "INVALID_RESPONSE", staged.response.status);
        }
        return toolResponse({
            project_ref: projectRef,
            environment_id: environmentId,
            deployment_id: deploymentId,
            release_id: release.release_id,
            release,
        });
    }
    if (staged.kind === "failed") {
        return releaseFailure(
            "frontend.upload_project_web_release",
            staged.status >= 400 && staged.status < 500 && staged.status !== 408 && !staged.transportError
                ? "HTTP_ERROR"
                : "OUTCOME_UNKNOWN",
            staged.status,
        );
    }
    const archive = await source.createArchive();
    try {
        return await uploadProjectWebRelease(http, projectRef, environmentId, deploymentId, archive.archivePath);
    } finally {
        await archive.cleanup();
    }
}

export async function uploadFrontendSource(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
    archivePath: string,
): Promise<ToolResponse> {
    const endpoint = `${deploymentEndpoint(projectRef, deploymentId)}/deploy/upload`;
    const archive = await verifiedArchive(archivePath);
    try {
        const response = await http.postBinary(endpoint, {
            stream: archiveStream(archive), byteLength: archive.sizeBytes,
        }, {
            contentType: FRONTEND_ARCHIVE_CONTENT_TYPE, contentLength: archive.sizeBytes,
            contentSha256: archive.sha256, maxJsonBytes: RESPONSE_MAX_BYTES,
            timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
        });
        if (!response.ok) {
            return releaseFailure("frontend.deploy_upload",
                response.status >= 400 && response.status < 500 ? "HTTP_ERROR" : "OUTCOME_UNKNOWN", response.status);
        }
        if (!response.data || typeof response.data !== "object"
            || !("success" in response.data) || response.data.success !== true) {
            return releaseFailure("frontend.deploy_upload", "INVALID_RESPONSE", response.status);
        }
        return toolResponse(response.data);
    } finally {
        await archive.handle.close();
    }
}

async function uploadReadback(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
    releaseId: string,
    uploadStatus: number,
): Promise<ToolResponse> {
    const response = await http.get(releasePath(projectRef, deploymentId, releaseId), {
        maxJsonBytes: RESPONSE_MAX_BYTES,
    });
    const release = response.ok && response.status === 200
        ? releaseEnvelope(response.data, { projectRef, deploymentId, releaseId })
        : null;
    if (!release) {
        return releaseFailure("frontend.upload_release", "OUTCOME_UNKNOWN", uploadStatus);
    }
    return toolResponse({ project_ref: projectRef, deployment_id: deploymentId, release });
}

interface PublicMutationReceipt {
    operation: string;
    status: string;
    responseStatus: number | null;
    failureCode: string | null;
}

interface ActivationIdentity {
    projectRef: string;
    deploymentId: string;
    releaseId: string;
    mutationId: string;
}

interface ActiveReleaseReadback {
    release: FrontendReleaseRecord | null;
    status: number;
}

function stableJson(candidate: unknown): string {
    if (candidate === null || typeof candidate !== "object") return JSON.stringify(candidate);
    if (Array.isArray(candidate)) return `[${candidate.map(stableJson).join(",")}]`;
    const record = candidate as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => (
        `${JSON.stringify(key)}:${stableJson(record[key])}`
    )).join(",")}}`;
}

function activationFingerprint(identity: ActivationIdentity & {
    expectedActiveReleaseId: string;
    expectedActivationId: string;
}): string {
    return createHash("sha256").update(stableJson({
        project_ref: identity.projectRef,
        deployment_id: identity.deploymentId,
        release_id: identity.releaseId,
        expected_active_release_id: identity.expectedActiveReleaseId,
        activation_id: identity.mutationId,
        expected_activation_id: identity.expectedActivationId,
    })).digest("hex");
}

function activationResourceKey(deploymentId: string): string {
    return `v1/frontend_release/${Buffer.from(deploymentId, "utf8").toString("base64url")}`;
}

function publicMutationReceipt(candidate: unknown, expected: {
    projectRef: string;
    mutationId: string;
    resourceKey: string;
    requestFingerprint: string;
}): PublicMutationReceipt | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const envelope = candidate as Record<string, unknown>;
    const mutation = safeMutationStatus(envelope.mutation);
    if (!mutation || !exactKeys(envelope, ["project_ref", "mutation"])
        || envelope.project_ref !== expected.projectRef
        || mutation.project_ref !== expected.projectRef || mutation.mutation_id !== expected.mutationId
        || mutation.resource_key !== expected.resourceKey
        || mutation.request_fingerprint !== expected.requestFingerprint) return null;
    return {
        operation: mutation.operation,
        status: mutation.status,
        responseStatus: mutation.response_status,
        failureCode: mutation.failure_code,
    };
}

function activationReceipt(candidate: unknown, input: {
    projectRef: string;
    deploymentId: string;
    releaseId: string;
    mutationId: string;
}): FrontendReleaseRecord | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const record = candidate as Record<string, unknown>;
    const release = releaseRecord(record.release);
    const mutation = record.mutation as Record<string, unknown> | null;
    if (!release || !mutation || !exactKeys(record, [
        "project_ref", "deployment_id", "active_release_id", "activation_id", "release", "mutation",
    ]) || !exactKeys(mutation, ["mutation_id", "status", "replayed"])
        || record.project_ref !== input.projectRef || record.deployment_id !== input.deploymentId
        || record.active_release_id !== input.releaseId || record.activation_id !== input.mutationId
        || release.project_ref !== input.projectRef || release.deployment_id !== input.deploymentId
        || release.release_id !== input.releaseId || mutation.mutation_id !== input.mutationId
        || mutation.status !== "succeeded" || typeof mutation.replayed !== "boolean") return null;
    return release;
}

async function activeReleaseReadback(
    http: FrontendReleaseHttp,
    identity: ActivationIdentity,
): Promise<ActiveReleaseReadback> {
    const snapshot = await activeReleaseSnapshotReadback(http, identity);
    if (!snapshot.release) return snapshot;
    const releaseRead = await http.get(releasePath(
        identity.projectRef,
        identity.deploymentId,
        identity.releaseId,
    ), { maxJsonBytes: RESPONSE_MAX_BYTES });
    const release = releaseRead.ok && releaseRead.status === 200
        ? releaseEnvelope(releaseRead.data, {
            projectRef: identity.projectRef,
            deploymentId: identity.deploymentId,
            releaseId: identity.releaseId,
        })
        : null;
    return { release, status: releaseRead.status };
}

async function activeReleaseSnapshotReadback(
    http: FrontendReleaseHttp,
    identity: ActivationIdentity,
): Promise<ActiveReleaseReadback> {
    const snapshot = await readActiveFrontendRelease(http, identity.projectRef, identity.deploymentId);
    if ("failure" in snapshot) return { release: null, status: snapshot.status };
    const inventory = snapshot.inventory;
    if (inventory.active_release_id !== identity.releaseId
        || inventory.active_activation_id !== identity.mutationId) {
        return { release: null, status: 200 };
    }
    return { release: inventory.releases[0] ?? null, status: 200 };
}

async function readActiveFrontendRelease(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
): Promise<ActiveReleaseSnapshot> {
    const response = await http.get(`${deploymentEndpoint(projectRef, deploymentId)}/active-release`, {
        maxJsonBytes: RESPONSE_MAX_BYTES,
    });
    const inventory = response.ok && response.status === 200
        ? releaseInventory(response.data, { projectRef, deploymentId }) : null;
    if (inventory) {
        if (inventory.next_cursor !== null
            || inventory.releases.length !== (inventory.active_release_id === null ? 0 : 1)
            || (inventory.releases[0] && inventory.releases[0].release_id !== inventory.active_release_id)) {
            return { failure: releaseReadFailure("frontend.get_active_release", response), status: response.status };
        }
        return { inventory };
    }
    if (response.status === 404) {
        return {
            failure: {
                isError: true,
                content: [{ type: "text", text: JSON.stringify({
                    ok: false, operation: "frontend.get_active_release",
                    error: { code: "DEPLOYMENT_UPGRADE_REQUIRED", http_status: 404,
                        message: `${DEPLOYMENT_UPGRADE} Check that the deployment exists and upgrade the server if this endpoint is unavailable.` },
                }) }],
            },
            status: response.status,
        };
    }
    return { failure: releaseReadFailure("frontend.get_active_release", response), status: response.status };
}

export async function getActiveFrontendRelease(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
): Promise<ToolResponse> {
    const snapshot = await readActiveFrontendRelease(http, projectRef, deploymentId);
    return "failure" in snapshot ? snapshot.failure : toolResponse(snapshot.inventory);
}

function deploymentLiveUrl(candidate: unknown): string | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const value = (candidate as Record<string, unknown>).deployment_url;
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const url = new URL(value.trim());
        return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
    } catch {
        return null;
    }
}

async function verifyLiveDeployment(url: string): Promise<{
    ok: boolean;
    status: number;
    content_type: string | null;
    bytes: number;
    error_code: string | null;
}> {
    try {
        const response = await fetch(url, {
            method: "GET",
            redirect: "follow",
            cache: "no-store",
            signal: AbortSignal.timeout(LIVE_CHECK_TIMEOUT_MS),
        });
        const contentLength = Number(response.headers.get("content-length") ?? "");
        if (Number.isFinite(contentLength) && contentLength > LIVE_RESPONSE_MAX_BYTES) {
            void response.body?.cancel().catch(() => undefined);
            return {
                ok: false, status: response.status,
                content_type: response.headers.get("content-type"), bytes: contentLength,
                error_code: "LIVE_RESPONSE_TOO_LARGE",
            };
        }
        let bytes = 0;
        const reader = response.body?.getReader();
        if (reader) {
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    bytes += value.byteLength;
                    if (bytes > LIVE_RESPONSE_MAX_BYTES) {
                        void reader.cancel().catch(() => undefined);
                        break;
                    }
                }
            } finally {
                reader.releaseLock();
            }
        }
        const ok = response.status === 200 && bytes > 0 && bytes <= LIVE_RESPONSE_MAX_BYTES;
        return {
            ok,
            status: response.status,
            content_type: response.headers.get("content-type"),
            bytes,
            error_code: bytes > LIVE_RESPONSE_MAX_BYTES ? "LIVE_RESPONSE_TOO_LARGE"
                : ok ? null : bytes === 0 ? "LIVE_RESPONSE_EMPTY" : "LIVE_RESPONSE_INVALID",
        };
    } catch (error: unknown) {
        const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        return {
            ok: false, status: 0, content_type: null, bytes: 0,
            error_code: timedOut ? "LIVE_CHECK_TIMEOUT" : "LIVE_CHECK_FAILED",
        };
    }
}

export async function verifyFrontendRelease(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
): Promise<ToolResponse> {
    const snapshot = await readActiveFrontendRelease(http, projectRef, deploymentId);
    if ("failure" in snapshot) return snapshot.failure;
    const inventory = snapshot.inventory;
    const release = inventory.releases[0];
    if (!release) return releaseFailure("frontend.verify_release", "NO_ACTIVE_RELEASE", 200);
    const deployment = await http.get(deploymentEndpoint(projectRef, deploymentId), {
        maxJsonBytes: RESPONSE_MAX_BYTES,
    });
    const liveUrl = deployment.ok && deployment.status === 200
        ? deploymentLiveUrl(deployment.data) : null;
    const live = liveUrl
        ? await verifyLiveDeployment(liveUrl)
        : { ok: false, status: 0, content_type: null, bytes: 0, error_code: "LIVE_URL_UNAVAILABLE" };
    let errorCode = live.error_code;
    if (live.ok) {
        try {
            const readback = await readActiveFrontendRelease(http, projectRef, deploymentId);
            if ("failure" in readback) errorCode = "ACTIVE_RELEASE_READBACK_FAILED";
            else if (readback.inventory.active_release_id !== inventory.active_release_id
                || readback.inventory.active_activation_id !== inventory.active_activation_id) {
                errorCode = "STALE_AUTHORITY";
            }
        } catch {
            errorCode = "ACTIVE_RELEASE_READBACK_FAILED";
        }
    }
    const ok = errorCode === null;
    const receipt = {
        schema: "supacloud.frontend-release-verification.v1",
        ok,
        error_code: errorCode,
        project_ref: projectRef,
        deployment_id: deploymentId,
        active_release_id: inventory.active_release_id,
        active_activation_id: inventory.active_activation_id,
        release,
        live: {
            url: liveUrl,
            status: live.status,
            content_type: live.content_type,
            bytes: live.bytes,
            error_code: live.error_code,
        },
        checked_at: new Date().toISOString(),
    };
    return {
        content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }],
        ...(ok ? {} : { isError: true }),
    };
}

export async function readFrontendReleaseAuthority(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
): Promise<ToolResponse> {
    return getActiveFrontendRelease(http, projectRef, deploymentId);
}

export async function publishFrontendRelease(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
    archiveSource: FrontendReleaseUploadSource,
    expectedTreeSha256: string,
): Promise<ToolResponse> {
    const authority = await readActiveFrontendRelease(http, projectRef, deploymentId);
    if ("failure" in authority) return authority.failure;
    const inventory = authority.inventory;
    const current = inventory.releases[0];
    if (current?.tree_sha256 === expectedTreeSha256) {
        return toolResponse({
            operation: "frontend.deploy", project_ref: projectRef, deployment_id: deploymentId,
            active_release_id: inventory.active_release_id, activation_id: inventory.active_activation_id,
            release: current, unchanged: true,
        });
    }

    let stagedReleaseId: string | null = null;
    if (typeof archiveSource === "object" && archiveSource !== null && "manifest" in archiveSource) {
        const blobOutcome = await tryStageFrontendReleaseViaBlobs({
            http,
            projectRef,
            deploymentId,
            manifest: archiveSource.manifest,
            endpoints: frontendReleaseBlobEndpoints(projectRef, deploymentId),
        });
        if (blobOutcome.kind === "assembled") {
            const assembled = releaseEnvelope(blobOutcome.response.data, {
                projectRef,
                deploymentId,
                expectedTreeSha256,
            });
            if (!assembled) {
                return releaseFailure("frontend.deploy", "INVALID_RESPONSE", blobOutcome.response.status);
            }
            stagedReleaseId = assembled.release_id;
        } else if (blobOutcome.kind === "failed") {
            return releaseFailure(
                "frontend.upload_release",
                blobOutcome.status >= 400 && blobOutcome.status < 500 && blobOutcome.status !== 408 && !blobOutcome.transportError
                    ? "HTTP_ERROR"
                    : "OUTCOME_UNKNOWN",
                blobOutcome.status,
            );
        }
    }

    if (stagedReleaseId === null) {
        const archive = typeof archiveSource === "string"
            ? { archivePath: archiveSource }
            : typeof archiveSource === "function"
                ? await archiveSource()
                : await archiveSource.createArchive();
        let uploaded: ToolResponse;
        try {
            uploaded = await uploadFrontendReleaseWithReadback(http, projectRef, deploymentId, archive.archivePath, false);
        } finally {
            if ("cleanup" in archive) await archive.cleanup();
        }
        if (uploaded.isError) return uploaded;
        const value: unknown = JSON.parse(uploaded.content[0]!.text);
        const envelope = value && typeof value === "object" && !Array.isArray(value)
            ? value as Record<string, unknown> : null;
        const candidate = envelope?.release;
        const release = candidate && typeof candidate === "object" && !Array.isArray(candidate)
            ? candidate as Record<string, unknown> : null;
        if (!release || release.tree_sha256 !== expectedTreeSha256
            || typeof release.release_id !== "string" || !RELEASE_ID_PATTERN.test(release.release_id)) {
            return releaseFailure("frontend.deploy", "INVALID_RESPONSE", 200);
        }
        stagedReleaseId = release.release_id;
    }
    const release = { release_id: stagedReleaseId };
    const mutationId = crypto.randomUUID();
    const activated = await activateFrontendReleaseWithReadback(http, {
        projectRef, deploymentId, releaseId: release.release_id, mutationId,
        expectedActiveReleaseId: inventory.active_release_id ?? "absent",
        expectedActivationId: inventory.active_activation_id ?? "absent",
    }, activeReleaseSnapshotReadback);
    const activatedPayload: Record<string, unknown> = JSON.parse(activated.content[0]!.text);
    const active = activatedPayload.release;
    const treeMismatch = !activated.isError && (!active || typeof active !== "object"
        || !("tree_sha256" in active) || active.tree_sha256 !== expectedTreeSha256);
    return {
        ...toolResponse({
            ...(treeMismatch ? { ok: false, error: { code: "OUTCOME_UNKNOWN", http_status: 200 } } : activatedPayload),
            operation: "frontend.deploy",
            mutation_id: mutationId,
            target_release_id: release.release_id,
            previous_release_id: inventory.active_release_id,
            previous_activation_id: inventory.active_activation_id,
        }),
        ...(activated.isError || treeMismatch ? { isError: true } : {}),
    };
}

type FrontendRollbackIdentity = ActivationIdentity & {
    expectedActiveReleaseId: string;
    expectedActivationId: string;
};

function boundRollbackResponse(result: ToolResponse, input: FrontendRollbackIdentity): ToolResponse {
    const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    return {
        ...toolResponse({
            ...payload,
            operation: "frontend.rollback",
            project_ref: input.projectRef,
            deployment_id: input.deploymentId,
            target_release_id: input.releaseId,
            mutation_id: input.mutationId,
            expected_active_release_id: input.expectedActiveReleaseId,
            expected_activation_id: input.expectedActivationId,
            ...(!result.isError ? {
                rollback: true,
                previous_release_id: input.expectedActiveReleaseId,
                previous_activation_id: input.expectedActivationId,
            } : {}),
        }),
        ...(result.isError ? { isError: true } : {}),
    };
}

async function rollbackBoundFrontendRelease(
    http: FrontendReleaseHttp,
    input: FrontendRollbackIdentity,
): Promise<ToolResponse> {
    const authority = await readActiveFrontendRelease(http, input.projectRef, input.deploymentId);
    if ("failure" in authority) return boundRollbackResponse(authority.failure, input);
    const current = authority.inventory;
    // A repeated completed request must prove its original fingerprint, not just its target.
    if (current.active_release_id === input.releaseId && current.active_activation_id === input.mutationId) {
        return boundRollbackResponse(await activationReadback(http, input, input.mutationId, 200), input);
    }
    if (current.active_release_id !== input.expectedActiveReleaseId
        || current.active_activation_id !== input.expectedActivationId) {
        return boundRollbackResponse(releaseFailure("frontend.rollback", "STALE_AUTHORITY", 409), input);
    }
    const target = await getFrontendRelease(http, input.projectRef, input.deploymentId, input.releaseId);
    if (target.isError) return boundRollbackResponse(target, input);
    return boundRollbackResponse(await activateFrontendRelease(http, input), input);
}

export async function rollbackFrontendRelease(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
    releaseId?: string,
    options: {
        expectedActiveReleaseId?: string;
        expectedActivationId?: string;
        mutationId?: string;
    } = {},
): Promise<ToolResponse> {
    if (releaseId !== undefined && !RELEASE_ID_PATTERN.test(releaseId)) {
        throw new Error("'release_id' must be a SHA-256 digest");
    }
    const bound = options.expectedActiveReleaseId !== undefined
        || options.expectedActivationId !== undefined
        || options.mutationId !== undefined;
    if (bound) {
        const { expectedActiveReleaseId, expectedActivationId, mutationId } = options;
        if (releaseId === undefined || expectedActiveReleaseId === undefined
            || expectedActivationId === undefined || mutationId === undefined) {
            throw new Error("'release_id', 'expected_active_release_id', 'expected_activation_id', and 'mutation_id' are required together for a bound rollback");
        }
        if (!RELEASE_ID_PATTERN.test(expectedActiveReleaseId)) {
            throw new Error("'expected_active_release_id' must be a SHA-256 digest");
        }
        if (!MUTATION_ID_PATTERN.test(expectedActivationId)) {
            throw new Error("'expected_activation_id' must be a UUIDv4");
        }
        if (!MUTATION_ID_PATTERN.test(mutationId)) {
            throw new Error("'mutation_id' must be a UUIDv4");
        }
        if (releaseId === expectedActiveReleaseId || mutationId === expectedActivationId) {
            throw new Error("Bound rollback requires a different target release and a distinct mutation UUID");
        }
        return rollbackBoundFrontendRelease(http, {
            projectRef, deploymentId, releaseId, expectedActiveReleaseId, expectedActivationId, mutationId,
        });
    }
    const authority: ActiveReleaseSnapshot & { previousRelease?: FrontendReleaseRecord } = releaseId === undefined
        ? await readPreviousFrontendRelease(http, projectRef, deploymentId)
        : await readActiveFrontendRelease(http, projectRef, deploymentId);
    if ("failure" in authority) return authority.failure;
    const inventory = authority.inventory;
    if (releaseId === undefined) {
        releaseId = authority.previousRelease?.release_id;
    }
    if (releaseId === undefined) return releaseFailure("frontend.rollback", "NO_PREVIOUS_RELEASE", 409);
    if (inventory.active_release_id === releaseId) {
        return toolResponse({
            project_ref: projectRef,
            deployment_id: deploymentId,
            active_release_id: releaseId,
            activation_id: inventory.active_activation_id,
            unchanged: true,
        });
    }
    if (inventory.active_release_id === null || inventory.active_activation_id === null) {
        return releaseFailure("frontend.rollback", "NO_ACTIVE_RELEASE", 409);
    }
    if (!authority.previousRelease) {
        const target = await getFrontendRelease(http, projectRef, deploymentId, releaseId);
        if (target.isError) return target;
    }
    const mutationId = crypto.randomUUID();
    const activation = await activateFrontendRelease(http, {
        projectRef,
        deploymentId,
        releaseId,
        expectedActiveReleaseId: inventory.active_release_id,
        expectedActivationId: inventory.active_activation_id,
        mutationId,
    });
    if (activation.isError) {
        return {
            ...toolResponse({
                ...JSON.parse(activation.content[0]!.text),
                operation: "frontend.rollback",
                mutation_id: mutationId,
                target_release_id: releaseId,
                expected_active_release_id: inventory.active_release_id,
                expected_activation_id: inventory.active_activation_id,
            }),
            isError: true,
        };
    }
    return toolResponse({
        ...JSON.parse(activation.content[0]!.text),
        rollback: true,
        previous_release_id: inventory.active_release_id,
        previous_activation_id: inventory.active_activation_id,
    });
}

async function readPreviousFrontendRelease(
    http: FrontendReleaseHttp,
    projectRef: string,
    deploymentId: string,
): Promise<ActiveReleaseSnapshot & { previousRelease?: FrontendReleaseRecord }> {
    const response = await http.get(`${deploymentEndpoint(projectRef, deploymentId)}/rollback-release`, {
        maxJsonBytes: RESPONSE_MAX_BYTES,
    });
    if (!response.ok && response.status === 404) {
        return {
            failure: releaseFailure("frontend.rollback", "PREVIOUS_RELEASE_UNSUPPORTED", 404),
            status: 404,
        };
    }
    const data = response.data;
    const value = data && typeof data === "object" && !Array.isArray(data)
        ? data as Record<string, unknown> : null;
    const activeReleaseId = value ? nullableIdentity(value.active_release_id, RELEASE_ID_PATTERN) : undefined;
    const activeActivationId = value ? nullableIdentity(value.active_activation_id, MUTATION_ID_PATTERN) : undefined;
    const previousActivationId = value ? nullableIdentity(value.previous_activation_id, MUTATION_ID_PATTERN) : undefined;
    const previous = value?.previous_release === null ? null : releaseRecord(value?.previous_release);
    if (!response.ok || response.status !== 200 || !value || !exactKeys(value, [
        "schema", "project_ref", "deployment_id", "active_release_id", "active_activation_id",
        "previous_release", "previous_activation_id",
    ]) || value.schema !== "supacloud.frontend-rollback-snapshot.v1"
        || value.project_ref !== projectRef || value.deployment_id !== deploymentId
        || activeReleaseId === undefined || activeActivationId === undefined || previousActivationId === undefined
        || (activeReleaseId === null) !== (activeActivationId === null)
        || (previous === null && value.previous_release !== null)
        || (previous === null) !== (previousActivationId === null)
        || (previous && (activeReleaseId === null || previous.project_ref !== projectRef
            || previous.deployment_id !== deploymentId))) {
        return { failure: releaseReadFailure("frontend.rollback", response), status: response.status };
    }
    return {
        inventory: {
            project_ref: projectRef, deployment_id: deploymentId,
            active_release_id: activeReleaseId, active_activation_id: activeActivationId,
            releases: [], next_cursor: null,
        },
        ...(previous ? { previousRelease: previous } : {}),
    };
}

export async function activateFrontendRelease(
    http: FrontendReleaseHttp,
    input: {
        projectRef: string;
        deploymentId: string;
        releaseId: string;
        expectedActiveReleaseId: string;
        expectedActivationId: string;
        mutationId: string;
    },
): Promise<ToolResponse> {
    return activateFrontendReleaseWithReadback(http, input, activeReleaseReadback);
}

async function activateFrontendReleaseWithReadback(
    http: FrontendReleaseHttp,
    input: ActivationIdentity & { expectedActiveReleaseId: string; expectedActivationId: string },
    readActive: (http: FrontendReleaseHttp, identity: ActivationIdentity) => Promise<ActiveReleaseReadback>,
): Promise<ToolResponse> {
    const mutationId = input.mutationId;
    if (!MUTATION_ID_PATTERN.test(mutationId)) throw new Error("'mutation_id' must be a UUIDv4");
    if (input.expectedActiveReleaseId !== "absent" && !RELEASE_ID_PATTERN.test(input.expectedActiveReleaseId)) {
        throw new Error("'expected_active_release_id' is invalid");
    }
    if (input.expectedActivationId !== "absent" && !MUTATION_ID_PATTERN.test(input.expectedActivationId)) {
        throw new Error("'expected_activation_id' is invalid");
    }
    const endpoint = `${releasePath(input.projectRef, input.deploymentId, input.releaseId)}/activate`;
    const response = await http.post(endpoint, {
        expected_active_release_id: input.expectedActiveReleaseId,
        expected_activation_id: input.expectedActivationId,
        mutation_id: mutationId,
    }, {
        maxJsonBytes: RESPONSE_MAX_BYTES,
        responseTimeoutMs: MUTATION_RESPONSE_TIMEOUT_MS,
    });
    const release = activationReceipt(response.data, { ...input, mutationId });
    if (!response.ok || response.status !== 200 || !release) {
        if (response.status >= 400 && response.status < 500 && response.status !== 408
            && !response.transportError) {
            return releaseFailure("frontend.activate_release", "HTTP_ERROR", response.status);
        }
        return activationReadback(http, input, mutationId, response.status);
    }
    const readback = await readActive(http, { ...input, mutationId });
    if (!readback.release || readback.release.tree_sha256 !== release.tree_sha256) {
        return releaseFailure("frontend.activate_release", "OUTCOME_UNKNOWN", readback.status);
    }
    return toolResponse({
        project_ref: input.projectRef,
        deployment_id: input.deploymentId,
        active_release_id: input.releaseId,
        activation_id: mutationId,
        release: readback.release,
    });
}

async function activationReadback(
    http: FrontendReleaseHttp,
    input: {
        projectRef: string;
        deploymentId: string;
        releaseId: string;
        expectedActiveReleaseId: string;
        expectedActivationId: string;
    },
    mutationId: string,
    activationStatus: number,
): Promise<ToolResponse> {
    const mutationRead = await http.get(
        `/v1/projects/${encodeURIComponent(input.projectRef)}/mutations/${mutationId}`,
        { maxJsonBytes: RESPONSE_MAX_BYTES },
    );
    const mutationEnvelope = mutationRead.data as Record<string, unknown> | null;
    const mutation = mutationRead.ok && mutationRead.status === 200 ? publicMutationReceipt(mutationRead.data, {
        projectRef: input.projectRef,
        mutationId,
        resourceKey: activationResourceKey(input.deploymentId),
        requestFingerprint: activationFingerprint({ ...input, mutationId }),
    }) : null;
    if (!mutation || mutationEnvelope?.project_ref !== input.projectRef
        || mutation.operation !== "frontend.release.activate" || mutation.status !== "succeeded"
        || mutation.responseStatus !== 200 || mutation.failureCode !== null) {
        return releaseFailure("frontend.activate_release", "OUTCOME_UNKNOWN", activationStatus);
    }
    const readback = await activeReleaseReadback(http, { ...input, mutationId });
    if (!readback.release) {
        return releaseFailure("frontend.activate_release", "OUTCOME_UNKNOWN", activationStatus);
    }
    return toolResponse({
        project_ref: input.projectRef,
        deployment_id: input.deploymentId,
        active_release_id: input.releaseId,
        activation_id: mutationId,
        release: readback.release,
    });
}
