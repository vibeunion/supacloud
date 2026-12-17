import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    FRONTEND_ARCHIVE_FORMAT,
    FRONTEND_ARCHIVE_RELEASE_SCHEMA,
    FRONTEND_BLOB_CONTENT_TYPE,
    FRONTEND_BLOB_PLAN_SCHEMA,
} from "@supacloud/delivery/frontend-archive";
import { collectArchiveFiles, createFrontendArchive } from "./deploy-tools";
import {
    collectFrontendManifest,
    FRONTEND_BLOB_STREAM_CHUNK_BYTES,
} from "./frontend-release-blobs";
import {
    publishFrontendRelease,
    uploadProjectWebReleaseFromDirectory,
    type FrontendReleaseHttp,
} from "./frontend-release-control";

const PROJECT_REF = "abcdefghijklmnopqrst";
const DEPLOYMENT_ID = "web";
const ENVIRONMENT_ID = "production";
const FIXED_TIME = "2026-10-11T00:00:00.000Z";
const tempDirs = new Set<string>();

afterEach(async () => {
    await Promise.all([...tempDirs].map((dir) => rm(dir, { recursive: true, force: true })));
    tempDirs.clear();
});

async function makeSiteDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-cli-blob-test-"));
    tempDirs.add(dir);
    await mkdir(join(dir, "assets"), { recursive: true });
    return dir;
}

function sha256Hex(bytes: Uint8Array | string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function makeMockBlobServer() {
    const storedBlobs = new Map<string, Uint8Array>();
    const releases = new Map<string, Record<string, unknown>>();
    let activeReleaseId: string | null = null;
    let activeActivationId: string | null = null;
    const putCalls: Array<{ sha256: string; size: number; maxChunkBytes: number }> = [];
    const postRequestOptions: Array<{
        path: string;
        options?: { maxJsonBytes?: number; timeoutMs?: number; responseTimeoutMs?: number };
    }> = [];
    let postBinaryCalls = 0;
    let failNextBlobPutStatus: number | null = null;
    let planUnsupportedStatus: number | null = null;

    const http: FrontendReleaseHttp = {
        async get<T = unknown>(path: string) {
            if (path.endsWith("/active-release")) {
                const active = activeReleaseId ? releases.get(activeReleaseId) ?? null : null;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        active_release_id: activeReleaseId,
                        active_activation_id: activeActivationId,
                        releases: active ? [active] : [],
                        next_cursor: null,
                    } as T,
                };
            }
            const releaseMatch = /\/releases\/([0-9a-f]{64})$/u.exec(path);
            if (releaseMatch) {
                const found = releases.get(releaseMatch[1]!);
                if (!found) return { ok: false, status: 404, data: { error: "Not found" } as T };
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: found,
                    } as T,
                };
            }
            return { ok: false, status: 404, data: { error: "Not found" } as T };
        },
        async post<T = unknown>(
            path: string,
            body?: unknown,
            options?: { maxJsonBytes?: number; timeoutMs?: number; responseTimeoutMs?: number },
        ) {
            postRequestOptions.push({ path, options });
            if (path.includes("/releases/plan") || path.includes("/web-release/plan")) {
                if (planUnsupportedStatus !== null) {
                    return {
                        ok: false,
                        status: planUnsupportedStatus,
                        data: { code: "FRONTEND_RELEASE_BLOBS_UNSUPPORTED" } as T,
                    };
                }
                const payload = body as { files: Array<{ path: string; sha256: string; size: number }> };
                const unique = new Map<string, number>();
                let totalBytes = 0;
                for (const file of payload.files) {
                    unique.set(file.sha256, file.size);
                    totalBytes += file.size;
                }
                const treeHash = createHash("sha256");
                for (const file of [...payload.files].sort((a, b) => a.path.localeCompare(b.path))) {
                    const pathBytes = Buffer.from(file.path, "utf8");
                    const frame = Buffer.alloc(12);
                    frame.writeUInt32BE(pathBytes.byteLength, 0);
                    frame.writeBigUInt64BE(BigInt(file.size), 4);
                    treeHash.update(frame).update(pathBytes).update(Buffer.from(file.sha256, "hex"));
                }
                const treeSha256 = treeHash.digest("hex");
                const existing = [...releases.values()].find((r) => r.tree_sha256 === treeSha256);
                const missing = existing
                    ? []
                    : [...unique.entries()]
                        .filter(([sha]) => !storedBlobs.has(sha))
                        .map(([sha256, size]) => ({ sha256, size }));
                return {
                    ok: true,
                    status: 200,
                    data: {
                        schema: FRONTEND_BLOB_PLAN_SCHEMA,
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        tree_sha256: treeSha256,
                        file_count: payload.files.length,
                        total_bytes: totalBytes,
                        missing_blobs: missing,
                        existing_release_id: existing ? (existing.release_id as string) : null,
                    } as T,
                };
            }
            if (path.includes("/releases/assemble") || path.includes("/web-release/assemble")) {
                const payload = body as { files: Array<{ path: string; sha256: string; size: number }> };
                for (const file of payload.files) {
                    if (!storedBlobs.has(file.sha256)) {
                        return { ok: false, status: 409, data: { code: "FRONTEND_RELEASE_BLOBS_MISSING" } as T };
                    }
                }
                const treeHash = createHash("sha256");
                let totalBytes = 0;
                for (const file of [...payload.files].sort((a, b) => a.path.localeCompare(b.path))) {
                    const pathBytes = Buffer.from(file.path, "utf8");
                    const frame = Buffer.alloc(12);
                    frame.writeUInt32BE(pathBytes.byteLength, 0);
                    frame.writeBigUInt64BE(BigInt(file.size), 4);
                    treeHash.update(frame).update(pathBytes).update(Buffer.from(file.sha256, "hex"));
                    totalBytes += file.size;
                }
                const treeSha256 = treeHash.digest("hex");
                const releaseId = sha256Hex(`assembled:${treeSha256}`);
                const record = {
                    schema: FRONTEND_ARCHIVE_RELEASE_SCHEMA,
                    project_ref: PROJECT_REF,
                    deployment_id: DEPLOYMENT_ID,
                    release_id: releaseId,
                    sha256: releaseId,
                    tree_sha256: treeSha256,
                    size_bytes: Math.max(1, totalBytes),
                    file_count: payload.files.length,
                    created_at: FIXED_TIME,
                    kind: "prebuilt_static",
                    archive_format: FRONTEND_ARCHIVE_FORMAT,
                };
                releases.set(releaseId, record);
                if (path.includes("/web-release/assemble")) {
                    return {
                        ok: true,
                        status: 201,
                        data: {
                            ok: true,
                            project_ref: PROJECT_REF,
                            environment_id: ENVIRONMENT_ID,
                            deployment_id: DEPLOYMENT_ID,
                            release_id: releaseId,
                            release: record,
                        } as T,
                    };
                }
                return {
                    ok: true,
                    status: 201,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        release: record,
                    } as T,
                };
            }
            const activateMatch = /\/releases\/([0-9a-f]{64})\/activate$/u.exec(path);
            if (activateMatch) {
                const releaseId = activateMatch[1]!;
                const release = releases.get(releaseId);
                const payload = body as {
                    mutation_id: string;
                    expected_active_release_id: string;
                    expected_activation_id: string;
                };
                if (!release) return { ok: false, status: 404, data: { error: "Not found" } as T };
                if ((activeReleaseId ?? "absent") !== payload.expected_active_release_id
                    || (activeActivationId ?? "absent") !== payload.expected_activation_id) {
                    return { ok: false, status: 409, data: { code: "FRONTEND_RELEASE_REVISION_CONFLICT" } as T };
                }
                activeReleaseId = releaseId;
                activeActivationId = payload.mutation_id;
                return {
                    ok: true,
                    status: 200,
                    data: {
                        project_ref: PROJECT_REF,
                        deployment_id: DEPLOYMENT_ID,
                        active_release_id: releaseId,
                        activation_id: payload.mutation_id,
                        release,
                        mutation: {
                            mutation_id: payload.mutation_id,
                            status: "succeeded",
                            replayed: false,
                        },
                    } as T,
                };
            }
            return { ok: false, status: 404, data: { error: "Not found" } as T };
        },
        async postBinary<T = unknown>(
            path: string,
            body: { stream: ReadableStream<Uint8Array>; byteLength: number },
            options: { contentType: string; contentLength: number; contentSha256: string; maxJsonBytes: number },
        ) {
            postBinaryCalls += 1;
            const chunks: Uint8Array[] = [];
            const reader = body.stream.getReader();
            while (true) {
                const next = await reader.read();
                if (next.done) break;
                chunks.push(next.value);
            }
            const bytes = Buffer.concat(chunks);
            expect(bytes.byteLength).toBe(options.contentLength);
            const record = {
                schema: FRONTEND_ARCHIVE_RELEASE_SCHEMA,
                project_ref: PROJECT_REF,
                deployment_id: DEPLOYMENT_ID,
                release_id: options.contentSha256,
                sha256: options.contentSha256,
                tree_sha256: lastFallbackTreeSha256,
                size_bytes: options.contentLength,
                file_count: lastFallbackFileCount,
                created_at: FIXED_TIME,
                kind: "prebuilt_static",
                archive_format: FRONTEND_ARCHIVE_FORMAT,
            };
            releases.set(options.contentSha256, record);
            if (path.includes("/web-release")) {
                return {
                    ok: true,
                    status: 201,
                    data: {
                        ok: true,
                        project_ref: PROJECT_REF,
                        environment_id: ENVIRONMENT_ID,
                        deployment_id: DEPLOYMENT_ID,
                        release_id: options.contentSha256,
                        release: record,
                    } as T,
                };
            }
            return {
                ok: true,
                status: 201,
                data: {
                    project_ref: PROJECT_REF,
                    deployment_id: DEPLOYMENT_ID,
                    release: record,
                } as T,
            };
        },
        async putBinary<T = unknown>(
            _path: string,
            body: { stream: ReadableStream<Uint8Array>; byteLength: number },
            options: { contentType: string; contentLength: number; contentSha256: string; maxJsonBytes: number },
        ) {
            expect(options.contentType).toBe(FRONTEND_BLOB_CONTENT_TYPE);
            if (failNextBlobPutStatus !== null) {
                const status = failNextBlobPutStatus;
                failNextBlobPutStatus = null;
                await body.stream.cancel().catch(() => undefined);
                return { ok: false, status, data: { error: "Injected upload interruption" } as T };
            }
            const chunks: Uint8Array[] = [];
            let maxChunkBytes = 0;
            const reader = body.stream.getReader();
            while (true) {
                const next = await reader.read();
                if (next.done) break;
                maxChunkBytes = Math.max(maxChunkBytes, next.value.byteLength);
                chunks.push(new Uint8Array(next.value));
            }
            const merged = Buffer.concat(chunks);
            expect(merged.byteLength).toBe(options.contentLength);
            expect(sha256Hex(merged)).toBe(options.contentSha256);
            const created = !storedBlobs.has(options.contentSha256);
            storedBlobs.set(options.contentSha256, merged);
            putCalls.push({
                sha256: options.contentSha256,
                size: options.contentLength,
                maxChunkBytes,
            });
            return {
                ok: true,
                status: created ? 201 : 200,
                data: {
                    project_ref: PROJECT_REF,
                    deployment_id: DEPLOYMENT_ID,
                    blob: { sha256: options.contentSha256, size_bytes: options.contentLength },
                    created,
                } as T,
            };
        },
    };

    let lastFallbackTreeSha256 = "";
    let lastFallbackFileCount = 1;

    return {
        http,
        storedBlobs,
        putCalls,
        postRequestOptions,
        getPostBinaryCalls: () => postBinaryCalls,
        getActiveReleaseId: () => activeReleaseId,
        injectNextBlobPutFailure: (status: number) => {
            failNextBlobPutStatus = status;
        },
        setPlanUnsupportedStatus: (status: number | null) => {
            planUnsupportedStatus = status;
        },
        setFallbackTreeExpectation: (treeSha256: string, fileCount: number) => {
            lastFallbackTreeSha256 = treeSha256;
            lastFallbackFileCount = fileCount;
        },
    };
}

describe("Slice 3 content-addressed frontend blob upload", () => {
    test("collectFrontendManifest matches collectArchiveFiles treeSha256 and rejects symlinks", async () => {
        const dir = await makeSiteDir();
        await writeFile(join(dir, "index.html"), "<!doctype html><title>app</title>");
        await writeFile(join(dir, "assets", "bundle.js"), "x".repeat(150 * 1024));
        await writeFile(join(dir, "assets", "copy.js"), "x".repeat(150 * 1024));
        await writeFile(join(dir, ".nojekyll"), "");

        const manifest = await collectFrontendManifest(dir, { requireIndexHtml: true });
        const legacy = await collectArchiveFiles(dir);
        expect(manifest.treeSha256).toBe(legacy.treeSha256);
        expect(manifest.fileCount).toBe(4);
        expect(manifest.totalBytes).toBe(legacy.bytes);
        // Duplicate content shares a single blob entry in blobPaths
        expect(manifest.blobPaths.size).toBe(3);

        await symlink(join(dir, "index.html"), join(dir, "linked.html"));
        await expect(collectFrontendManifest(dir)).rejects.toThrow("symbolic links");
    });

    test("uploads only changed blobs in <= 64 KiB streaming chunks without creating a local tar.zst archive", async () => {
        const dir = await makeSiteDir();
        const largeBundle = "console.log('chunk');\n".repeat(8000); // ~176 KiB (> 2 chunks)
        await writeFile(join(dir, "index.html"), "<!doctype html><h1>v1</h1>");
        await writeFile(join(dir, "assets", "app.js"), largeBundle);
        await writeFile(join(dir, ".nojekyll"), "");

        const server = makeMockBlobServer();
        let archiveCreated = false;

        const v1Manifest = await collectFrontendManifest(dir);
        const v1Result = await publishFrontendRelease(
            server.http,
            PROJECT_REF,
            DEPLOYMENT_ID,
            {
                manifest: v1Manifest,
                createArchive: async () => {
                    archiveCreated = true;
                    return createFrontendArchive(dir);
                },
            },
            v1Manifest.treeSha256,
        );
        expect(v1Result.isError).toBeUndefined();
        expect(archiveCreated).toBe(false);
        expect(server.getPostBinaryCalls()).toBe(0);
        expect(server.putCalls).toHaveLength(3);
        expect(Math.max(...server.putCalls.map((call) => call.maxChunkBytes)))
            .toBeLessThanOrEqual(FRONTEND_BLOB_STREAM_CHUNK_BYTES);

        const v1ActiveId = server.getActiveReleaseId();
        expect(v1ActiveId).not.toBeNull();

        // Modify only index.html -> uploads ONLY 1 blob
        server.putCalls.length = 0;
        const v2Html = "<!doctype html><h1>v2</h1>";
        await writeFile(join(dir, "index.html"), v2Html);
        const v2Manifest = await collectFrontendManifest(dir);
        const v2Result = await publishFrontendRelease(
            server.http,
            PROJECT_REF,
            DEPLOYMENT_ID,
            {
                manifest: v2Manifest,
                createArchive: async () => {
                    archiveCreated = true;
                    return createFrontendArchive(dir);
                },
            },
            v2Manifest.treeSha256,
        );
        expect(v2Result.isError).toBeUndefined();
        expect(archiveCreated).toBe(false);
        expect(server.putCalls).toEqual([
            {
                sha256: sha256Hex(v2Html),
                size: Buffer.byteLength(v2Html),
                maxChunkBytes: Buffer.byteLength(v2Html),
            },
        ]);
        expect(server.getActiveReleaseId()).not.toBe(v1ActiveId);
    });

    test("grants blob plan and assemble requests the upload transport timeout", async () => {
        const dir = await makeSiteDir();
        await writeFile(join(dir, "index.html"), "<!doctype html><h1>timeout</h1>");
        await writeFile(join(dir, "assets", "app.js"), "export const timeout = true;");

        const server = makeMockBlobServer();
        const manifest = await collectFrontendManifest(dir);
        const published = await publishFrontendRelease(
            server.http,
            PROJECT_REF,
            DEPLOYMENT_ID,
            { manifest, createArchive: () => createFrontendArchive(dir) },
            manifest.treeSha256,
        );
        expect(published.isError).toBeUndefined();

        const plan = server.postRequestOptions.find(({ path }) => path.endsWith("/releases/plan"));
        const assemble = server.postRequestOptions.find(({ path }) => path.endsWith("/releases/assemble"));
        expect(plan?.options?.timeoutMs).toBe(10 * 60 * 1000);
        expect(assemble?.options?.timeoutMs).toBe(10 * 60 * 1000);
        expect(assemble?.options?.responseTimeoutMs).toBe(10 * 60 * 1000);
    });

    test("resumes an interrupted multi-blob upload without re-sending completed blobs", async () => {
        const dir = await makeSiteDir();
        await writeFile(join(dir, "index.html"), "<!doctype html><h1>resume</h1>");
        await writeFile(join(dir, "assets", "a.js"), "export const a = 1;");
        await writeFile(join(dir, "assets", "b.js"), "export const b = 2;");

        const server = makeMockBlobServer();
        const manifest = await collectFrontendManifest(dir);

        // First blob succeeds, second blob encounters 503 interruption
        let putAttempt = 0;
        const basePut = server.http.putBinary!;
        server.http.putBinary = async (path, body, options) => {
            putAttempt += 1;
            if (putAttempt === 2) {
                await body.stream.cancel().catch(() => undefined);
                return { ok: false, status: 503, data: { error: "Temporary gateway error" } as never };
            }
            return basePut(path, body, options);
        };

        const interrupted = await publishFrontendRelease(
            server.http,
            PROJECT_REF,
            DEPLOYMENT_ID,
            { manifest, createArchive: () => createFrontendArchive(dir) },
            manifest.treeSha256,
        );
        expect(interrupted.isError).toBe(true);
        expect(server.storedBlobs.size).toBe(1);
        expect(server.getActiveReleaseId()).toBeNull();

        // Retry resumes and uploads only the remaining 2 blobs
        server.putCalls.length = 0;
        const resumed = await publishFrontendRelease(
            server.http,
            PROJECT_REF,
            DEPLOYMENT_ID,
            { manifest, createArchive: () => createFrontendArchive(dir) },
            manifest.treeSha256,
        );
        expect(resumed.isError).toBeUndefined();
        expect(server.putCalls).toHaveLength(2);
        expect(server.storedBlobs.size).toBe(3);
        expect(server.getActiveReleaseId()).not.toBeNull();
    });

    test("falls back automatically to whole-archive tar.zst when older server returns 404 or 501 on plan", async () => {
        const dir = await makeSiteDir();
        await writeFile(join(dir, "index.html"), "<!doctype html><h1>fallback</h1>");
        await writeFile(join(dir, "assets", "app.js"), "console.log('legacy');");

        for (const unsupportedStatus of [404, 501]) {
            const server = makeMockBlobServer();
            server.setPlanUnsupportedStatus(unsupportedStatus);
            const manifest = await collectFrontendManifest(dir);
            server.setFallbackTreeExpectation(manifest.treeSha256, manifest.fileCount);

            let archiveBuilds = 0;
            const published = await publishFrontendRelease(
                server.http,
                PROJECT_REF,
                DEPLOYMENT_ID,
                {
                    manifest,
                    createArchive: async () => {
                        archiveBuilds += 1;
                        return createFrontendArchive(dir);
                    },
                },
                manifest.treeSha256,
            );
            expect(published.isError).toBeUndefined();
            expect(archiveBuilds).toBe(1);
            expect(server.getPostBinaryCalls()).toBe(1);
            expect(server.putCalls).toHaveLength(0);

            const projectWeb = await uploadProjectWebReleaseFromDirectory(
                server.http,
                PROJECT_REF,
                ENVIRONMENT_ID,
                DEPLOYMENT_ID,
                {
                    manifest,
                    createArchive: () => createFrontendArchive(dir),
                },
            );
            expect(projectWeb.isError).toBeUndefined();
            expect(server.getPostBinaryCalls()).toBe(2);
        }
    });
});
