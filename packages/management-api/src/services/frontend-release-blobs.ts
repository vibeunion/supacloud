import { createHash, type Hash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdtemp,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
  utimes,
} from "node:fs/promises";
import { once } from "node:events";
import { basename, join } from "node:path";
import { constants as zstdConstants, createZstdCompress } from "node:zlib";
import { pack } from "tar-stream";
import {
  computeFrontendTreeSha256,
  FRONTEND_ARCHIVE_MAX_TAR_BYTES,
  FRONTEND_BLOB_GC_SCHEMA,
  FRONTEND_BLOB_PLAN_SCHEMA,
  validateFrontendManifestEntries,
  type FrontendBlobDescriptor,
  type FrontendManifestFileEntry,
} from "@supacloud/delivery/frontend-archive";
import {
  assertFrontendIdentity,
  FRONTEND_RELEASE_BLOB_MAX_BYTES,
  RELEASE_ID_PATTERN,
  frontendReleaseError,
  nodeErrorCode,
  type FrontendBlobCommitReceipt,
  type FrontendBlobGcReceipt,
  type FrontendBlobReleasePlan,
  type FrontendBlobUploadSession,
  type FrontendReleaseRecord,
  type VerifiedStagedFrontendBlob,
} from "./frontend-release-contract";
import {
  assertBoundEntry,
  assertDirectoryBinding,
  assertTrustedDirectoryChain,
  boundDirectoryPath,
  fileIdentity,
  openTrustedDirectory,
  openVerifiedFile,
  pathIdentity,
  removeBoundDirectory,
  sameFile,
  treeFiles,
  trustedDirectoryIdentity,
  type DirectoryIdentity,
  type FileIdentity,
  type FrontendReleaseStorage,
  type OpenDirectoryBinding,
} from "./frontend-release-storage";

const BLOB_STREAM_CHUNK_BYTES = 64 * 1024;
const STAGED_BLOB_FILENAME = "blob";
const BLOB_UPLOAD_LEASE_FILENAME = "upload-lease.json";
const BLOB_UPLOAD_LEASE_TTL_MS = 5 * 60_000;
const BLOB_UPLOAD_LEASE_HEARTBEAT_MS = 30_000;

interface PreparedBlobState {
  projectRef: string;
  deploymentId: string;
  blobSha256: string;
  expectedLength: number;
  stagingRoot: string;
  stagingRootBinding: OpenDirectoryBinding;
  stagingDir: string;
  stagingDirBinding: OpenDirectoryBinding;
  stagingDirIdentity: DirectoryIdentity;
  blobHandle: Awaited<ReturnType<typeof open>>;
  blobIdentity: FileIdentity | null;
  hash: Hash;
  written: number;
  status: "open" | "finished" | "consuming" | "closed";
  releaseActiveCount: () => void;
  leaseHeartbeat: ReturnType<typeof setInterval> | null;
}

export function parseValidatedFrontendManifest(
  entries: readonly FrontendManifestFileEntry[],
): FrontendManifestFileEntry[] {
  try {
    return validateFrontendManifestEntries(entries);
  } catch (error: unknown) {
    throw frontendReleaseError(
      "FRONTEND_RELEASE_MANIFEST_INVALID",
      400,
      error instanceof Error ? error.message : "Frontend release manifest is invalid",
    );
  }
}

async function writeBlobChunk(state: PreparedBlobState, chunk: Uint8Array): Promise<void> {
  if (state.status !== "open") {
    throw frontendReleaseError("FRONTEND_RELEASE_UPLOAD_CLOSED", 409, "Frontend blob upload is closed");
  }
  if (state.written + chunk.byteLength > state.expectedLength) {
    throw frontendReleaseError(
      "FRONTEND_RELEASE_CONTENT_LENGTH_MISMATCH",
      400,
      "Frontend blob upload length does not match Content-Length",
    );
  }
  let chunkOffset = 0;
  while (chunkOffset < chunk.byteLength) {
    const written = await state.blobHandle.write(
      chunk,
      chunkOffset,
      chunk.byteLength - chunkOffset,
      state.written + chunkOffset,
    );
    if (written.bytesWritten === 0) throw new Error("Frontend blob staging write made no progress");
    chunkOffset += written.bytesWritten;
  }
  state.hash.update(chunk);
  state.written += chunk.byteLength;
}

async function finishBlobUpload(
  state: PreparedBlobState,
  expectedSha256: string,
): Promise<VerifiedStagedFrontendBlob> {
  if (state.status !== "open") {
    throw frontendReleaseError("FRONTEND_RELEASE_UPLOAD_CLOSED", 409, "Frontend blob upload is closed");
  }
  if (state.written !== state.expectedLength) {
    throw frontendReleaseError(
      "FRONTEND_RELEASE_CONTENT_LENGTH_MISMATCH",
      400,
      "Frontend blob upload length does not match Content-Length",
    );
  }
  if (!RELEASE_ID_PATTERN.test(expectedSha256) || expectedSha256 !== state.blobSha256) {
    throw frontendReleaseError(
      "FRONTEND_RELEASE_SHA_MISMATCH",
      400,
      "Frontend blob expected SHA-256 does not match target blob",
    );
  }
  await state.blobHandle.sync();
  state.blobIdentity = fileIdentity(await state.blobHandle.stat());
  const digest = state.hash.digest("hex");
  state.status = "finished";
  if (state.blobIdentity.size !== state.expectedLength || digest !== state.blobSha256) {
    throw frontendReleaseError(
      digest === state.blobSha256 ? "FRONTEND_RELEASE_CONTENT_LENGTH_MISMATCH" : "FRONTEND_RELEASE_SHA_MISMATCH",
      400,
      digest === state.blobSha256
        ? "Frontend blob upload length does not match Content-Length"
        : "Frontend blob SHA-256 does not match target digest",
    );
  }
  return Object.freeze({ size_bytes: state.expectedLength, sha256: digest });
}

async function* streamDeterministicTarZstdFromBlobs(
  blobsDir: string,
  sortedEntries: readonly FrontendManifestFileEntry[],
): AsyncGenerator<Uint8Array> {
  const archive = pack();
  const compressor = createZstdCompress({
    params: { [zstdConstants.ZSTD_c_compressionLevel]: 3 },
  });
  let tarBytes = 0;
  archive.on("data", (chunk: unknown) => {
    if (chunk instanceof Uint8Array) {
      tarBytes += chunk.byteLength;
    }
    if (tarBytes > FRONTEND_ARCHIVE_MAX_TAR_BYTES) {
      const limitError = frontendReleaseError(
        "FRONTEND_RELEASE_ARCHIVE_TOO_LARGE",
        413,
        "Frontend assembled tar exceeds release limits",
      );
      archive.destroy(limitError);
      compressor.destroy(limitError);
    }
  });
  archive.on("error", (error) => {
    compressor.destroy(error);
  });
  archive.pipe(compressor);

  const producer = (async () => {
    const buffer = Buffer.allocUnsafe(BLOB_STREAM_CHUNK_BYTES);
    for (const file of sortedEntries) {
      const verified = await openVerifiedFile(join(blobsDir, file.sha256), file.size);
      try {
        if (verified.sha256 !== file.sha256) {
          throw frontendReleaseError(
            "FRONTEND_RELEASE_STORAGE_INVALID",
            500,
            "Frontend stored blob digest verification failed",
          );
        }
        const entryStream = archive.entry({
          name: file.path,
          type: "file",
          size: file.size,
          mode: 0o644,
          uid: 0,
          gid: 0,
          uname: "",
          gname: "",
          mtime: new Date(0),
        });
        let entryError: unknown = null;
        entryStream.once("error", (err) => {
          entryError = err;
        });
        let offset = 0;
        while (offset < file.size) {
          if (entryError) throw entryError;
          const toRead = Math.min(buffer.byteLength, file.size - offset);
          const { bytesRead } = await verified.handle.read(buffer, 0, toRead, offset);
          if (bytesRead === 0) {
            throw frontendReleaseError(
              "FRONTEND_RELEASE_STORAGE_INVALID",
              500,
              "Frontend stored blob ended prematurely while assembling",
            );
          }
          const slice = Buffer.from(buffer.subarray(0, bytesRead));
          if (!entryStream.write(slice)) {
            await once(entryStream, "drain");
          }
          offset += bytesRead;
        }
        await new Promise<void>((resolve, reject) => {
          entryStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
      } finally {
        await verified.handle.close();
      }
    }
    archive.finalize();
  })();

  try {
    for await (const chunk of compressor) {
      if (!(chunk instanceof Uint8Array)) {
        throw new Error("Invalid compressed archive output chunk");
      }
      yield chunk;
    }
    await producer;
  } catch (error: unknown) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    archive.destroy(normalized);
    compressor.destroy(normalized);
    await producer.catch(() => undefined);
    throw error;
  }
}

export class FrontendReleaseBlobStore {
  private readonly stagedBlobs = new WeakMap<VerifiedStagedFrontendBlob, PreparedBlobState>();
  private readonly activeUploads = new Map<string, number>();

  constructor(private readonly storage: FrontendReleaseStorage) {}

  private deploymentKey(projectRef: string, deploymentId: string): string {
    return `${projectRef}/${deploymentId}`;
  }

  private blobsDir(projectRef: string, deploymentId: string): string {
    return join(this.storage.deploymentDirectory(projectRef, deploymentId), "blobs");
  }

  private trackUploadOpen(projectRef: string, deploymentId: string): () => void {
    const key = this.deploymentKey(projectRef, deploymentId);
    this.activeUploads.set(key, (this.activeUploads.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.activeUploads.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeUploads.delete(key);
      } else {
        this.activeUploads.set(key, remaining);
      }
    };
  }

  hasActiveBlobUpload(projectRef: string, deploymentId: string): boolean {
    return (this.activeUploads.get(this.deploymentKey(projectRef, deploymentId)) ?? 0) > 0;
  }

  async assertNoActiveBlobUploads(projectRef: string, deploymentId: string): Promise<void> {
    if (this.hasActiveBlobUpload(projectRef, deploymentId)) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_BLOB_UPLOAD_ACTIVE",
        409,
        "Cannot mutate frontend blobs while a blob upload is active",
      );
    }
    const stagingRoot = join(this.blobsDir(projectRef, deploymentId), ".staging");
    const stagingStat = await lstat(stagingRoot).catch((error: unknown) => {
      if (nodeErrorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!stagingStat) return;
    const stagingBinding = await openTrustedDirectory(stagingRoot);
    try {
      const boundStagingRoot = boundDirectoryPath(stagingBinding);
      const entries = await readdir(boundStagingRoot, { withFileTypes: true });
      const nowMs = Date.now();
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith("blob-")) {
          throw frontendReleaseError(
            "FRONTEND_RELEASE_STORAGE_INVALID",
            500,
            "Frontend blob staging entry is invalid",
          );
        }
        const entryPath = join(boundStagingRoot, entry.name);
        const leasePath = join(entryPath, BLOB_UPLOAD_LEASE_FILENAME);
        const leaseStat = await lstat(leasePath).catch((error: unknown) => {
          if (nodeErrorCode(error) === "ENOENT") return null;
          throw error;
        });
        let heartbeatMs: number;
        if (leaseStat !== null) {
          if (!leaseStat.isFile() || leaseStat.isSymbolicLink()) {
            throw frontendReleaseError(
              "FRONTEND_RELEASE_STORAGE_UNTRUSTED",
              500,
              "Frontend blob upload lease is invalid",
            );
          }
          heartbeatMs = leaseStat.mtimeMs;
        } else {
          const directoryStat = await lstat(entryPath);
          if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
            throw frontendReleaseError(
              "FRONTEND_RELEASE_STORAGE_UNTRUSTED",
              500,
              "Frontend blob upload staging entry is invalid",
            );
          }
          heartbeatMs = directoryStat.mtimeMs;
        }
        if (nowMs - heartbeatMs <= BLOB_UPLOAD_LEASE_TTL_MS) {
          throw frontendReleaseError(
            "FRONTEND_RELEASE_BLOB_UPLOAD_ACTIVE",
            409,
            "Cannot mutate frontend blobs while a blob upload is active",
          );
        }
      }
      await assertDirectoryBinding(stagingRoot, stagingBinding);
    } finally {
      await stagingBinding.handle.close();
    }
  }

  private async ensureBlobsDirs(projectRef: string, deploymentId: string): Promise<{
    blobsDir: string;
    stagingRoot: string;
  }> {
    const baseDir = this.storage.baseDirectory();
    await assertTrustedDirectoryChain(baseDir);
    await trustedDirectoryIdentity(join(baseDir, projectRef));
    await trustedDirectoryIdentity(this.storage.deploymentDirectory(projectRef, deploymentId));
    const blobsDir = this.blobsDir(projectRef, deploymentId);
    await this.storage.ensureTrustedPrivateDirectory(blobsDir);
    const stagingRoot = join(blobsDir, ".staging");
    await this.storage.ensureTrustedPrivateDirectory(stagingRoot);
    return { blobsDir, stagingRoot };
  }

  private async hasVerifiedBlob(
    blobsDir: string,
    blobSha256: string,
    expectedSize: number,
  ): Promise<boolean> {
    const blobPath = join(blobsDir, blobSha256);
    const metadata = await lstat(blobPath).catch((error: unknown) => {
      if (nodeErrorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!metadata) return false;
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o222) !== 0) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_STORAGE_INVALID",
        500,
        "Frontend blob store entry permissions or type are invalid",
      );
    }
    let verified: Awaited<ReturnType<typeof openVerifiedFile>>;
    try {
      verified = await openVerifiedFile(blobPath, expectedSize);
    } catch {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_STORAGE_INVALID",
        500,
        "Frontend stored blob size or identity is invalid",
      );
    }
    try {
      if (verified.sha256 !== blobSha256) {
        throw frontendReleaseError(
          "FRONTEND_RELEASE_STORAGE_INVALID",
          500,
          "Frontend stored blob digest mismatch",
        );
      }
      return true;
    } finally {
      await verified.handle.close();
    }
  }

  private async findExistingReleaseByTree(
    projectRef: string,
    deploymentId: string,
    treeSha256: string,
  ): Promise<FrontendReleaseRecord | null> {
    const active = await this.storage.activeRelease(projectRef, deploymentId);
    if (active && active.tree_sha256 === treeSha256) {
      return this.storage.releaseRecord(projectRef, deploymentId, active.release_id);
    }
    const releaseIds = await this.storage.retainedReleaseIds(projectRef, deploymentId);
    for (const releaseId of releaseIds) {
      if (active?.release_id === releaseId) continue;
      const metadata = await this.storage.releaseRecordMetadata(projectRef, deploymentId, releaseId);
      if (metadata.tree_sha256 !== treeSha256) continue;
      // 元数据匹配后再做完整归档/构建树校验，避免逐个历史 release 重算摘要。
      // 未命中的历史 release 由 inventory/GC/rollback 的完整校验负责，
      // 不能让无关历史损坏阻塞新版本 plan/assemble。
      const record = await this.storage.releaseRecord(projectRef, deploymentId, releaseId);
      if (record.tree_sha256 === treeSha256) return record;
    }
    return null;
  }

  private uniqueBlobs(entries: readonly FrontendManifestFileEntry[]): FrontendBlobDescriptor[] {
    const bySha = new Map<string, number>();
    for (const entry of entries) {
      bySha.set(entry.sha256, entry.size);
    }
    return [...bySha.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([sha256, size]) => ({ sha256, size }));
  }

  async planBlobRelease(
    projectRef: string,
    deploymentId: string,
    entries: readonly FrontendManifestFileEntry[],
  ): Promise<FrontendBlobReleasePlan> {
    assertFrontendIdentity(projectRef, deploymentId);
    const sorted = parseValidatedFrontendManifest(entries);
    await this.storage.assertMutationSupported(projectRef, deploymentId);
    const treeSha = computeFrontendTreeSha256(sorted);
    const totalBytes = sorted.reduce((sum, entry) => sum + entry.size, 0);
    const existing = await this.findExistingReleaseByTree(projectRef, deploymentId, treeSha);
    if (existing) {
      return {
        schema: FRONTEND_BLOB_PLAN_SCHEMA,
        project_ref: projectRef,
        deployment_id: deploymentId,
        tree_sha256: treeSha,
        file_count: sorted.length,
        total_bytes: totalBytes,
        missing_blobs: [],
        existing_release_id: existing.release_id,
      };
    }

    const blobsDir = this.blobsDir(projectRef, deploymentId);
    const blobsDirStat = await lstat(blobsDir).catch((error: unknown) => {
      if (nodeErrorCode(error) === "ENOENT") return null;
      throw error;
    });
    const descriptors = this.uniqueBlobs(sorted);
    if (!blobsDirStat) {
      return {
        schema: FRONTEND_BLOB_PLAN_SCHEMA,
        project_ref: projectRef,
        deployment_id: deploymentId,
        tree_sha256: treeSha,
        file_count: sorted.length,
        total_bytes: totalBytes,
        missing_blobs: descriptors,
        existing_release_id: null,
      };
    }

    const blobsBinding = await openTrustedDirectory(blobsDir);
    await blobsBinding.handle.close();

    const missingBlobs: FrontendBlobDescriptor[] = [];
    for (const descriptor of descriptors) {
      if (!(await this.hasVerifiedBlob(blobsDir, descriptor.sha256, descriptor.size))) {
        missingBlobs.push(descriptor);
      }
    }
    return {
      schema: FRONTEND_BLOB_PLAN_SCHEMA,
      project_ref: projectRef,
      deployment_id: deploymentId,
      tree_sha256: treeSha,
      file_count: sorted.length,
      total_bytes: totalBytes,
      missing_blobs: missingBlobs,
      existing_release_id: null,
    };
  }

  async prepareBlobUpload(
    projectRef: string,
    deploymentId: string,
    blobSha256: string,
    expectedLength: number,
  ): Promise<FrontendBlobUploadSession> {
    assertFrontendIdentity(projectRef, deploymentId);
    if (!RELEASE_ID_PATTERN.test(blobSha256)) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_BLOB_SHA_INVALID",
        400,
        "Frontend blob SHA-256 digest is invalid",
      );
    }
    if (!Number.isSafeInteger(expectedLength) || expectedLength < 0) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_CONTENT_LENGTH_INVALID",
        400,
        "Frontend blob Content-Length is invalid",
      );
    }
    if (expectedLength > FRONTEND_RELEASE_BLOB_MAX_BYTES) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_BLOB_TOO_LARGE",
        413,
        `Frontend blob exceeds ${FRONTEND_RELEASE_BLOB_MAX_BYTES} bytes`,
      );
    }
    await this.storage.assertMutationSupported(projectRef, deploymentId);
    const { stagingRoot } = await this.ensureBlobsDirs(projectRef, deploymentId);
    const stagingRootBinding = await openTrustedDirectory(stagingRoot);
    const releaseActiveCount = this.trackUploadOpen(projectRef, deploymentId);
    let stagingDirBinding: OpenDirectoryBinding | undefined;
    let blobHandle: Awaited<ReturnType<typeof open>> | undefined;
    let stagingDir = "";
    try {
      const boundStagingDir = await mkdtemp(join(boundDirectoryPath(stagingRootBinding), "blob-"));
      const stagingDirName = basename(boundStagingDir);
      stagingDir = join(stagingRoot, stagingDirName);
      await chmod(boundStagingDir, 0o700);
      const stagingDirIdentity = await pathIdentity(boundStagingDir, "directory");
      stagingDirBinding = await openTrustedDirectory(stagingDir);
      await assertBoundEntry(stagingRoot, stagingRootBinding, stagingDirName, stagingDirIdentity, "directory");
      const boundStagingDirPath = boundDirectoryPath(stagingDirBinding);
      const leasePath = join(boundStagingDirPath, BLOB_UPLOAD_LEASE_FILENAME);
      const leaseHandle = await open(
        leasePath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o600,
      );
      try {
        await leaseHandle.writeFile(JSON.stringify({
          schema: "supacloud.frontend-blob-upload-lease.v1",
          pid: process.pid,
          created_at: new Date().toISOString(),
        }), "utf8");
        await leaseHandle.sync();
      } finally {
        await leaseHandle.close();
      }
      const blobPath = join(boundStagingDirPath, STAGED_BLOB_FILENAME);
      blobHandle = await open(
        blobPath,
        fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o600,
      );
      const state: PreparedBlobState = {
        projectRef,
        deploymentId,
        blobSha256,
        expectedLength,
        stagingRoot,
        stagingRootBinding,
        stagingDir,
        stagingDirBinding,
        stagingDirIdentity,
        blobHandle,
        blobIdentity: null,
        hash: createHash("sha256"),
        written: 0,
        status: "open",
        releaseActiveCount,
        leaseHeartbeat: null,
      };
      const leaseHeartbeat = setInterval(() => {
        void utimes(leasePath, new Date(), new Date()).catch(() => undefined);
      }, BLOB_UPLOAD_LEASE_HEARTBEAT_MS);
      if (typeof leaseHeartbeat.unref === "function") leaseHeartbeat.unref();
      state.leaseHeartbeat = leaseHeartbeat;
      return Object.freeze({
        write: (chunk: Uint8Array) => writeBlobChunk(state, chunk),
        finish: async (expectedSha256: string) => {
          const descriptor = await finishBlobUpload(state, expectedSha256);
          this.stagedBlobs.set(descriptor, state);
          return descriptor;
        },
        abort: () => this.abortPreparedBlob(state),
      });
    } catch (error: unknown) {
      releaseActiveCount();
      await blobHandle?.close().catch(() => undefined);
      await stagingDirBinding?.handle.close().catch(() => undefined);
      if (stagingDir) await removeBoundDirectory(stagingDir).catch(() => undefined);
      await stagingRootBinding.handle.close().catch(() => undefined);
      throw error;
    }
  }

  private async abortPreparedBlob(state: PreparedBlobState): Promise<void> {
    if (state.status === "closed" || state.status === "consuming") return;
    state.status = "closed";
    state.releaseActiveCount();
    await state.blobHandle.close().catch(() => undefined);
    await this.removePreparedBlob(state);
  }

  private async removePreparedBlob(state: PreparedBlobState): Promise<void> {
    if (state.leaseHeartbeat) {
      clearInterval(state.leaseHeartbeat);
      state.leaseHeartbeat = null;
    }
    try {
      const boundStagingDir = boundDirectoryPath(state.stagingDirBinding);
      const entries = await readdir(boundStagingDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const entryPath = join(boundStagingDir, entry.name);
        if (entry.isDirectory()) {
          await removeBoundDirectory(entryPath);
        } else {
          await unlink(entryPath).catch(() => undefined);
        }
      }
      await state.stagingDirBinding.handle.sync();
      await assertBoundEntry(
        state.stagingRoot,
        state.stagingRootBinding,
        basename(state.stagingDir),
        state.stagingDirIdentity,
        "directory",
      );
      await rmdir(join(boundDirectoryPath(state.stagingRootBinding), basename(state.stagingDir)));
      await state.stagingRootBinding.handle.sync();
      await assertDirectoryBinding(state.stagingRoot, state.stagingRootBinding);
    } finally {
      state.releaseActiveCount();
      await state.stagingDirBinding.handle.close().catch(() => undefined);
      await state.stagingRootBinding.handle.close().catch(() => undefined);
    }
  }

  private async assertPreparedBlob(state: PreparedBlobState): Promise<void> {
    await assertBoundEntry(
      state.stagingRoot,
      state.stagingRootBinding,
      basename(state.stagingDir),
      state.stagingDirIdentity,
      "directory",
    );
    const current = fileIdentity(await state.blobHandle.stat());
    if (!state.blobIdentity || !sameFile(state.blobIdentity, current)
      || current.size !== state.expectedLength) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_STORAGE_UNTRUSTED",
        500,
        "Frontend staged blob identity changed",
      );
    }
    const requested = await pathIdentity(join(state.stagingDir, STAGED_BLOB_FILENAME), "file");
    if (requested.dev !== current.dev || requested.ino !== current.ino) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_STORAGE_UNTRUSTED",
        500,
        "Frontend staged blob path changed",
      );
    }
  }

  async commitBlobUpload(
    projectRef: string,
    deploymentId: string,
    blob: VerifiedStagedFrontendBlob,
  ): Promise<FrontendBlobCommitReceipt> {
    const state = this.stagedBlobs.get(blob);
    if (!state || state.status !== "finished" || state.projectRef !== projectRef
      || state.deploymentId !== deploymentId || state.blobIdentity === null
      || blob.size_bytes !== state.expectedLength || blob.sha256 !== state.blobSha256) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_BLOB_INVALID",
        400,
        "Frontend staged blob is invalid or already consumed",
      );
    }
    state.status = "consuming";
    this.stagedBlobs.delete(blob);
    let blobsBinding: OpenDirectoryBinding | undefined;
    try {
      await this.assertPreparedBlob(state);
      const blobsDir = this.blobsDir(projectRef, deploymentId);
      if (await this.hasVerifiedBlob(blobsDir, blob.sha256, blob.size_bytes)) {
        return {
          project_ref: projectRef,
          deployment_id: deploymentId,
          blob: { sha256: blob.sha256, size_bytes: blob.size_bytes },
          created: false,
        };
      }
      await state.blobHandle.chmod(0o444);
      await state.blobHandle.sync();
      const publishedIdentity = fileIdentity(await state.blobHandle.stat());
      await state.blobHandle.close();

      blobsBinding = await openTrustedDirectory(blobsDir);
      await assertDirectoryBinding(state.stagingDir, state.stagingDirBinding);
      await rename(
        join(boundDirectoryPath(state.stagingDirBinding), STAGED_BLOB_FILENAME),
        join(boundDirectoryPath(blobsBinding), blob.sha256),
      );
      await blobsBinding.handle.sync();
      await assertBoundEntry(
        blobsDir,
        blobsBinding,
        blob.sha256,
        { dev: publishedIdentity.dev, ino: publishedIdentity.ino },
        "file",
      );
      if (!(await this.hasVerifiedBlob(blobsDir, blob.sha256, blob.size_bytes))) {
        throw frontendReleaseError(
          "FRONTEND_RELEASE_STORAGE_INVALID",
          500,
          "Frontend committed blob read-back failed",
        );
      }
      return {
        project_ref: projectRef,
        deployment_id: deploymentId,
        blob: { sha256: blob.sha256, size_bytes: blob.size_bytes },
        created: true,
      };
    } finally {
      await blobsBinding?.handle.close().catch(() => undefined);
      await state.blobHandle.close().catch(() => undefined);
      state.status = "closed";
      await this.removePreparedBlob(state);
    }
  }

  async assembleReleaseFromBlobs(
    projectRef: string,
    deploymentId: string,
    entries: readonly FrontendManifestFileEntry[],
  ): Promise<FrontendReleaseRecord> {
    assertFrontendIdentity(projectRef, deploymentId);
    const sorted = parseValidatedFrontendManifest(entries);
    await this.storage.assertMutationSupported(projectRef, deploymentId);
    const expectedTreeSha = computeFrontendTreeSha256(sorted);

    const existing = await this.findExistingReleaseByTree(projectRef, deploymentId, expectedTreeSha);
    if (existing) return existing;

    const blobsDir = this.blobsDir(projectRef, deploymentId);
    const blobsDirStat = await lstat(blobsDir).catch((error: unknown) => {
      if (nodeErrorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!blobsDirStat) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_BLOBS_MISSING",
        409,
        "Frontend blobs must be uploaded before assembling release",
      );
    }
    const blobsBinding = await openTrustedDirectory(blobsDir);
    await blobsBinding.handle.close();

    for (const descriptor of this.uniqueBlobs(sorted)) {
      if (!(await this.hasVerifiedBlob(blobsDir, descriptor.sha256, descriptor.size))) {
        throw frontendReleaseError(
          "FRONTEND_RELEASE_BLOBS_MISSING",
          409,
          `Missing uploaded frontend blob ${descriptor.sha256}`,
        );
      }
    }

    const release = await this.storage.createReleaseFromArchiveStream(
      projectRef,
      deploymentId,
      streamDeterministicTarZstdFromBlobs(blobsDir, sorted),
    );
    if (release.tree_sha256 !== expectedTreeSha || release.file_count !== sorted.length) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_STORAGE_INVALID",
        500,
        "Frontend assembled release does not match verified manifest",
      );
    }
    return release;
  }

  async gcUnreferencedBlobs(
    projectRef: string,
    deploymentId: string,
    hasActiveMutation: () => Promise<boolean>,
  ): Promise<FrontendBlobGcReceipt> {
    assertFrontendIdentity(projectRef, deploymentId);
    await this.storage.assertMutationSupported(projectRef, deploymentId);
    await this.assertNoActiveBlobUploads(projectRef, deploymentId);
    if (await hasActiveMutation()) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_BUSY",
        409,
        "Frontend release activation remains unresolved",
      );
    }

    const active = await this.storage.activeRelease(projectRef, deploymentId);
    const releaseIds = await this.storage.retainedReleaseIds(projectRef, deploymentId);
    if (active && !releaseIds.includes(active.release_id)) {
      throw frontendReleaseError(
        "FRONTEND_RELEASE_AUTHORITY_INVALID",
        500,
        "Active frontend release is absent from retained inventory",
      );
    }

    const referencedBlobs = new Set<string>();
    for (const releaseId of releaseIds) {
      await this.storage.releaseRecord(projectRef, deploymentId, releaseId);
      const files = await treeFiles(this.storage.releaseBuildDir(projectRef, deploymentId, releaseId), true);
      for (const file of files) {
        referencedBlobs.add(file.sha256);
      }
    }

    const blobsDir = this.blobsDir(projectRef, deploymentId);
    const blobsDirStat = await lstat(blobsDir).catch((error: unknown) => {
      if (nodeErrorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!blobsDirStat) {
      return {
        schema: FRONTEND_BLOB_GC_SCHEMA,
        project_ref: projectRef,
        deployment_id: deploymentId,
        retained_blobs: 0,
        deleted_blobs: 0,
        freed_bytes: 0,
      };
    }

    const blobsBinding = await openTrustedDirectory(blobsDir);
    let retainedBlobs = 0;
    let deletedBlobs = 0;
    let freedBytes = 0;
    try {
      const boundBlobsDir = boundDirectoryPath(blobsBinding);
      const entries = await readdir(boundBlobsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === ".staging") {
          if (!entry.isDirectory()) {
            throw frontendReleaseError(
              "FRONTEND_RELEASE_STORAGE_INVALID",
              500,
              "Frontend blob staging entry is invalid",
            );
          }
          continue;
        }
        if (!entry.isFile() || !RELEASE_ID_PATTERN.test(entry.name)) {
          throw frontendReleaseError(
            "FRONTEND_RELEASE_STORAGE_INVALID",
            500,
            "Frontend blob store contains an invalid entry",
          );
        }
        if (referencedBlobs.has(entry.name)) {
          retainedBlobs += 1;
          continue;
        }
        const boundBlobPath = join(boundBlobsDir, entry.name);
        const metadata = await lstat(boundBlobPath);
        if (!metadata.isFile() || metadata.isSymbolicLink()) {
          throw frontendReleaseError(
            "FRONTEND_RELEASE_STORAGE_INVALID",
            500,
            "Frontend blob store entry changed type during GC",
          );
        }
        await unlink(boundBlobPath);
        deletedBlobs += 1;
        freedBytes += Number(metadata.size);
      }
      await blobsBinding.handle.sync();
      await assertDirectoryBinding(blobsDir, blobsBinding);
    } finally {
      await blobsBinding.handle.close();
    }

    return {
      schema: FRONTEND_BLOB_GC_SCHEMA,
      project_ref: projectRef,
      deployment_id: deploymentId,
      retained_blobs: retainedBlobs,
      deleted_blobs: deletedBlobs,
      freed_bytes: freedBytes,
    };
  }
}
