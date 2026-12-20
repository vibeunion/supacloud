import { createHash } from "node:crypto";
import { pack } from "tar-stream";

export const FRONTEND_ARCHIVE_FORMAT = "tar.zst" as const;
export const FRONTEND_ARCHIVE_RELEASE_SCHEMA = "supacloud.frontend-release.v2" as const;
export const FRONTEND_ARCHIVE_CONTENT_TYPE = "application/vnd.supacloud.frontend.tar+zstd";
export const FRONTEND_ARCHIVE_FILENAME = "archive.tar.zst";
export const FRONTEND_ARCHIVE_MAX_BYTES = 500 * 1024 * 1024;
export const FRONTEND_ARCHIVE_MAX_FILES = 10_000;
export const FRONTEND_ARCHIVE_MAX_SOURCE_BYTES = 500 * 1024 * 1024;
export const FRONTEND_ARCHIVE_MAX_TAR_BYTES = FRONTEND_ARCHIVE_MAX_SOURCE_BYTES + FRONTEND_ARCHIVE_MAX_FILES * 2048 + 1024;

export const FRONTEND_BLOB_CONTENT_TYPE = "application/octet-stream" as const;
export const FRONTEND_BLOB_PLAN_SCHEMA = "supacloud.frontend-blob-plan.v1" as const;
export const FRONTEND_BLOB_GC_SCHEMA = "supacloud.frontend-blob-gc.v1" as const;
export const FRONTEND_RELEASE_PRUNE_SCHEMA = "supacloud.frontend-release-prune.v1" as const;
export const FRONTEND_RELEASE_PRUNE_MAX_KEEP = 1_000;
export const FRONTEND_BLOB_MAX_BYTES = FRONTEND_ARCHIVE_MAX_SOURCE_BYTES;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

export interface FrontendArchiveEntry {
  path: string;
  size: number;
}

export interface FrontendManifestFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface FrontendBlobDescriptor {
  readonly sha256: string;
  readonly size: number;
}

export function assertFrontendArchivePath(path: string): void {
  if (!path || path.length > 1024 || Buffer.byteLength(path) > 4096 || path.startsWith("/")
    || path.includes("\\") || /[\u0000-\u001f\u007f]/u.test(path)
    || path.split("/").some(segment => !segment || segment === "." || segment === "..")
    || /^[A-Za-z]:/u.test(path)) throw new Error("Frontend archive contains an unsafe path");
}

export function validateFrontendManifestEntries(
  entries: readonly FrontendManifestFileEntry[],
): FrontendManifestFileEntry[] {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > FRONTEND_ARCHIVE_MAX_FILES) {
    throw new Error("Frontend manifest file count exceeds release limits");
  }
  const byPath = new Map<string, FrontendManifestFileEntry>();
  const sizeByBlob = new Map<string, number>();
  let totalBytes = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      throw new Error("Frontend manifest contains an invalid entry");
    }
    assertFrontendArchivePath(entry.path);
    if (byPath.has(entry.path)) {
      throw new Error(`Frontend manifest contains duplicate path: ${entry.path}`);
    }
    if (typeof entry.sha256 !== "string" || !SHA256_HEX_PATTERN.test(entry.sha256)) {
      throw new Error(`Frontend manifest entry has invalid SHA-256: ${entry.path}`);
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > FRONTEND_BLOB_MAX_BYTES) {
      throw new Error(`Frontend manifest entry has invalid size: ${entry.path}`);
    }
    const existingSize = sizeByBlob.get(entry.sha256);
    if (existingSize !== undefined && existingSize !== entry.size) {
      throw new Error(`Frontend manifest has conflicting sizes for blob ${entry.sha256}`);
    }
    sizeByBlob.set(entry.sha256, entry.size);
    totalBytes += entry.size;
    if (totalBytes > FRONTEND_ARCHIVE_MAX_SOURCE_BYTES) {
      throw new Error("Frontend manifest exceeds source byte limits");
    }
    byPath.set(entry.path, { path: entry.path, sha256: entry.sha256, size: entry.size });
  }

  if (!byPath.has("index.html")) {
    throw new Error("Frontend release manifest must contain index.html");
  }

  for (const path of byPath.keys()) {
    const segments = path.split("/");
    segments.pop();
    while (segments.length > 0) {
      if (byPath.has(segments.join("/"))) {
        throw new Error("Frontend manifest contains conflicting paths");
      }
      segments.pop();
    }
  }

  return [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path));
}

export function computeFrontendTreeSha256(entries: readonly FrontendManifestFileEntry[]): string {
  const sorted = [...entries].sort((left, right) => left.path.localeCompare(right.path));
  const hash = createHash("sha256");
  for (const file of sorted) {
    const pathBytes = Buffer.from(file.path, "utf8");
    const frame = Buffer.alloc(12);
    frame.writeUInt32BE(pathBytes.byteLength, 0);
    frame.writeBigUInt64BE(BigInt(file.size), 4);
    hash.update(frame).update(pathBytes).update(Buffer.from(file.sha256, "hex"));
  }
  return hash.digest("hex");
}

type BunZstdRuntime = {
  zstdCompress?: (data: Uint8Array, options?: { level?: number }) => Promise<Uint8Array>;
};

export async function createFrontendTarZstd(files: ReadonlyMap<string, Uint8Array>): Promise<Buffer> {
  // 通过 globalThis 取 Bun，避免在 Node 侧的类型检查中触发 TS2868。
  const bunRuntime = (globalThis as { Bun?: BunZstdRuntime }).Bun;
  const zstdCompress = bunRuntime?.zstdCompress;
  if (typeof zstdCompress !== "function") {
    throw new Error("Frontend archive creation requires Bun with zstd support");
  }
  if (files.size < 1 || files.size > FRONTEND_ARCHIVE_MAX_FILES) throw new Error("Frontend archive file count exceeds release limits");
  let sourceBytes = 0;
  const paths = [...files.keys()].sort();
  for (const path of paths) {
    assertFrontendArchivePath(path);
    sourceBytes += files.get(path)!.byteLength;
    if (sourceBytes > FRONTEND_ARCHIVE_MAX_SOURCE_BYTES) throw new Error("Frontend archive exceeds source byte limits");
    const segments = path.split("/");
    segments.pop();
    while (segments.length > 0) {
      if (files.has(segments.join("/"))) throw new Error("Frontend archive contains conflicting paths");
      segments.pop();
    }
  }
  const archive = pack();
  const collected = (async () => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of archive) {
      if (!(chunk instanceof Uint8Array)) throw new Error("Invalid tar output chunk");
      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      size += bytes.byteLength;
      if (size > FRONTEND_ARCHIVE_MAX_TAR_BYTES) throw new Error("Frontend tar exceeds release limits");
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, size);
  })();
  try {
    for (const path of paths) {
      const content = files.get(path)!;
      await new Promise<void>((resolve, reject) => archive.entry({
        name: path, type: "file", size: content.byteLength, mode: 0o644,
        uid: 0, gid: 0, uname: "", gname: "", mtime: new Date(0),
      }, Buffer.from(content.buffer, content.byteOffset, content.byteLength), error => error ? reject(error) : resolve()));
    }
    archive.finalize();
    const compressed = Buffer.from(await zstdCompress(await collected, { level: 3 }));
    if (compressed.byteLength > FRONTEND_ARCHIVE_MAX_BYTES) throw new Error("Frontend compressed archive exceeds release limits");
    return compressed;
  } catch (error: unknown) {
    archive.destroy(error instanceof Error ? error : new Error(String(error)));
    await collected.catch(() => undefined);
    throw error;
  }
}
