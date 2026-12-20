import { createHash, randomUUID } from "node:crypto";
import { extname } from "node:path";
import type { SQL } from "bun";
import { getProjectDb, resolveDbName, sql } from "../db";
import { documentIngestService } from "./document-ingest.service";
import {
  buildImageTransformRequest,
  runImageTransform,
  runPdfMetaTransform,
  runPdfPageTransform,
  runVideoFrameTransform,
  runVideoMetaTransform,
} from "./image-transform.service";
import { projectRepository } from "../repositories/project.repository";
import { logger } from "../utils/logger";
import { normalizeProjectConfig } from "../utils/project-config";
import {
  scanWithClamd,
  validateUploadSecurityWithRust,
  type ClamAvScanResult,
  type ClamdTransportOptions,
} from "./storage-security.service";
import { StorageService } from "./storage.service";

export const SIDECAR_BUCKET = ".supacloud_sidecars" as const;
export const QUARANTINE_BUCKET = ".supacloud_quarantine" as const;

export interface ProcessedImage {
  bytes: Uint8Array;
  contentType: string;
}

export type SidecarFormat = "webp" | "avif";

export interface StoragePostprocessPolicy {
  enabled: boolean;
  buckets: string[];
  strict_magic_bytes: boolean;
  block_svg_scripts: boolean;
  quarantine_until_clean: boolean;
  generate_sidecars: SidecarFormat[];
  sidecar_quality: number;
  clamav_enabled: boolean;
  extract_media_metadata: boolean;
  extract_video_cover: boolean;
  extract_pdf_cover: boolean;
  register_artifacts: boolean;
  max_file_bytes: number;
  auto_ingest_search_collection: string | null;
  auto_ingest_extensions: string[];
}

export const DEFAULT_AUTO_INGEST_EXTENSIONS = [
  ".pdf",
  ".docx",
  ".pptx",
  ".md",
  ".txt",
  ".html",
] as const;

export const DEFAULT_STORAGE_POSTPROCESS_POLICY: StoragePostprocessPolicy = {
  enabled: false,
  buckets: [],
  strict_magic_bytes: true,
  block_svg_scripts: true,
  quarantine_until_clean: false,
  generate_sidecars: ["webp"],
  sidecar_quality: 80,
  clamav_enabled: false,
  extract_media_metadata: true,
  extract_video_cover: false,
  extract_pdf_cover: false,
  register_artifacts: false,
  max_file_bytes: 50 * 1024 * 1024,
  auto_ingest_search_collection: null,
  auto_ingest_extensions: [...DEFAULT_AUTO_INGEST_EXTENSIONS],
};

export type StorageSidecarEntry = {
  format: "webp" | "avif" | "cover.webp";
  bucket_id: string;
  path: string;
  content_type: string;
  size_bytes: number;
};

export interface StoragePostprocessJobRow {
  id: string;
  project_ref: string;
  bucket_id: string;
  object_path: string;
  object_version: string | null;
  status: "pending" | "processing" | "completed" | "quarantined" | "failed";
  security_status: "pending" | "clean" | "quarantined" | "rejected";
  declared_mime: string | null;
  detected_mime: string | null;
  sha256: string | null;
  size_bytes: number | null;
  scan_result: Record<string, unknown>;
  sidecars: StorageSidecarEntry[];
  media_metadata: Record<string, unknown>;
  artifact_ids: string[];
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface StoragePostprocessDeps {
  db?: SQL;
  getProjectConfig?: (projectRef: string) => Promise<Record<string, unknown> | null>;
  updateProjectConfig?: (projectRef: string, config: Record<string, unknown>) => Promise<void>;
  downloadObject?: (projectRef: string, bucket: string, objectPath: string) => Promise<Uint8Array | null>;
  uploadObject?: (
    projectRef: string,
    bucket: string,
    objectPath: string,
    data: Uint8Array,
    contentType: string,
  ) => Promise<boolean>;
  clamdOptions?: ClamdTransportOptions;
  enqueuePgmq?: (projectRef: string, payload: Record<string, unknown>) => Promise<void>;
  registerArtifact?: (
    projectRef: string,
    input: {
      bucketId: string;
      objectPath: string;
      sha256: string;
      sizeBytes: number;
      mimeType: string;
      sidecars: StorageSidecarEntry[];
      mediaMetadata: Record<string, unknown>;
    },
  ) => Promise<string[]>;
  processImage?: (
    bytes: Uint8Array,
    format: SidecarFormat,
    quality: number,
  ) => Promise<ProcessedImage>;
  inspectMedia?: (
    bytes: Uint8Array,
    mime: string | undefined,
    ext: string | undefined,
  ) => Promise<Record<string, unknown> | null>;
  renderCover?: (bytes: Uint8Array) => Promise<Uint8Array | null>;
  ingestDocument?: (input: {
    projectRef: string;
    collection: string;
    bucket: string;
    path: string;
    bytes: Uint8Array;
    declaredMime: string | null;
  }) => Promise<{ embedded_chunks: number; skipped_chunks: number; format: string }>;
}

const RASTER_SIDECAR_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/tiff",
]);

function normalizeSidecarsList(raw: unknown): SidecarFormat[] {
  if (!Array.isArray(raw)) return [...DEFAULT_STORAGE_POSTPROCESS_POLICY.generate_sidecars];
  const valid = new Set<SidecarFormat>();
  for (const entry of raw) {
    if (entry === "webp" || entry === "avif") {
      valid.add(entry);
    }
  }
  return Array.from(valid);
}

export function normalizeStoragePostprocessPolicy(raw: unknown): StoragePostprocessPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ...DEFAULT_STORAGE_POSTPROCESS_POLICY,
      buckets: [],
      generate_sidecars: ["webp"],
      auto_ingest_extensions: [...DEFAULT_AUTO_INGEST_EXTENSIONS],
    };
  }
  const rec = raw as Record<string, unknown>;
  const buckets = Array.isArray(rec.buckets)
    ? rec.buckets.filter((b): b is string => typeof b === "string" && b.trim().length > 0).map((b) => b.trim())
    : [];
  const rawQuality = typeof rec.sidecar_quality === "number" ? rec.sidecar_quality : DEFAULT_STORAGE_POSTPROCESS_POLICY.sidecar_quality;
  const sidecarQuality = Math.min(100, Math.max(10, Math.round(Number.isFinite(rawQuality) ? rawQuality : 80)));
  const rawMaxBytes = typeof rec.max_file_bytes === "number" ? rec.max_file_bytes : DEFAULT_STORAGE_POSTPROCESS_POLICY.max_file_bytes;
  const maxFileBytes = Math.max(1024, Math.min(2 * 1024 * 1024 * 1024, Math.round(Number.isFinite(rawMaxBytes) ? rawMaxBytes : DEFAULT_STORAGE_POSTPROCESS_POLICY.max_file_bytes)));
  const autoIngestCollection = typeof rec.auto_ingest_search_collection === "string" && rec.auto_ingest_search_collection.trim()
    ? rec.auto_ingest_search_collection.trim()
    : null;
  const autoIngestExtensions = Array.isArray(rec.auto_ingest_extensions)
    ? rec.auto_ingest_extensions
        .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        .map((e) => (e.trim().startsWith(".") ? e.trim().toLowerCase() : `.${e.trim().toLowerCase()}`))
    : [...DEFAULT_AUTO_INGEST_EXTENSIONS];

  return {
    enabled: typeof rec.enabled === "boolean" ? rec.enabled : DEFAULT_STORAGE_POSTPROCESS_POLICY.enabled,
    buckets,
    strict_magic_bytes: typeof rec.strict_magic_bytes === "boolean"
      ? rec.strict_magic_bytes
      : DEFAULT_STORAGE_POSTPROCESS_POLICY.strict_magic_bytes,
    block_svg_scripts: typeof rec.block_svg_scripts === "boolean"
      ? rec.block_svg_scripts
      : DEFAULT_STORAGE_POSTPROCESS_POLICY.block_svg_scripts,
    quarantine_until_clean: typeof rec.quarantine_until_clean === "boolean"
      ? rec.quarantine_until_clean
      : DEFAULT_STORAGE_POSTPROCESS_POLICY.quarantine_until_clean,
    generate_sidecars: normalizeSidecarsList(rec.generate_sidecars),
    sidecar_quality: sidecarQuality,
    clamav_enabled: typeof rec.clamav_enabled === "boolean"
      ? rec.clamav_enabled
      : DEFAULT_STORAGE_POSTPROCESS_POLICY.clamav_enabled,
    extract_media_metadata: typeof rec.extract_media_metadata === "boolean"
      ? rec.extract_media_metadata
      : DEFAULT_STORAGE_POSTPROCESS_POLICY.extract_media_metadata,
    extract_video_cover: typeof rec.extract_video_cover === "boolean"
      ? rec.extract_video_cover
      : DEFAULT_STORAGE_POSTPROCESS_POLICY.extract_video_cover,
    extract_pdf_cover: typeof rec.extract_pdf_cover === "boolean"
      ? rec.extract_pdf_cover
      : DEFAULT_STORAGE_POSTPROCESS_POLICY.extract_pdf_cover,
    register_artifacts: typeof rec.register_artifacts === "boolean"
      ? rec.register_artifacts
      : DEFAULT_STORAGE_POSTPROCESS_POLICY.register_artifacts,
    max_file_bytes: maxFileBytes,
    auto_ingest_search_collection: autoIngestCollection,
    auto_ingest_extensions: autoIngestExtensions,
  };
}

export function sidecarObjectPath(
  bucket: string,
  objectPath: string,
  format: "webp" | "avif" | "cover.webp",
  version?: string | null,
): string {
  const cleanBucket = bucket.replace(/^\/+|\/+$/g, "");
  const cleanPath = objectPath.replace(/^\/+/, "");
  const safeVersion = typeof version === "string"
    ? version.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64)
    : "";
  return safeVersion
    ? `${cleanBucket}/${cleanPath}.${safeVersion}.${format}`
    : `${cleanBucket}/${cleanPath}.${format}`;
}

function parseJsonObject(val: unknown): Record<string, unknown> {
  if (!val) return {};
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function parseSidecars(val: unknown): StorageSidecarEntry[] {
  let parsed: unknown = val;
  if (typeof val === "string") {
    try {
      parsed = JSON.parse(val);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is StorageSidecarEntry => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const rec = item as Record<string, unknown>;
    return typeof rec.format === "string" && typeof rec.path === "string" && typeof rec.content_type === "string";
  });
}

function parseStringArray(val: unknown): string[] {
  let parsed: unknown = val;
  if (typeof val === "string") {
    try {
      parsed = JSON.parse(val);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

function mapJobRow(row: Record<string, unknown>): StoragePostprocessJobRow {
  return {
    id: String(row.id),
    project_ref: String(row.project_ref),
    bucket_id: String(row.bucket_id),
    object_path: String(row.object_path),
    object_version: row.object_version != null ? String(row.object_version) : null,
    status: String(row.status) as StoragePostprocessJobRow["status"],
    security_status: String(row.security_status) as StoragePostprocessJobRow["security_status"],
    declared_mime: row.declared_mime != null ? String(row.declared_mime) : null,
    detected_mime: row.detected_mime != null ? String(row.detected_mime) : null,
    sha256: row.sha256 != null ? String(row.sha256) : null,
    size_bytes: row.size_bytes != null ? Number(row.size_bytes) : null,
    scan_result: parseJsonObject(row.scan_result),
    sidecars: parseSidecars(row.sidecars),
    media_metadata: parseJsonObject(row.media_metadata),
    artifact_ids: parseStringArray(row.artifact_ids),
    attempts: Number(row.attempts ?? 0),
    max_attempts: Number(row.max_attempts ?? 3),
    last_error: row.last_error != null ? String(row.last_error) : null,
    created_at: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updated_at: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString(),
    completed_at: row.completed_at ? new Date(String(row.completed_at)).toISOString() : null,
  };
}

export class StoragePostprocessService {
  private readonly policyCache = new Map<string, { policy: StoragePostprocessPolicy; expiresAt: number }>();

  constructor(private readonly deps: StoragePostprocessDeps = {}) {}

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private async loadProjectConfig(projectRef: string): Promise<Record<string, unknown> | null> {
    if (this.deps.getProjectConfig) {
      return await this.deps.getProjectConfig(projectRef);
    }
    try {
      const project = await projectRepository.findByRef(projectRef);
      return project ? normalizeProjectConfig(project.config) : null;
    } catch {
      return null;
    }
  }

  async getPolicy(projectRef: string): Promise<StoragePostprocessPolicy> {
    const cached = this.policyCache.get(projectRef);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.policy;
    }
    const cfg = await this.loadProjectConfig(projectRef);
    const policy = normalizeStoragePostprocessPolicy(cfg?.storage_postprocess);
    this.policyCache.set(projectRef, { policy, expiresAt: Date.now() + 10_000 });
    return policy;
  }

  async updatePolicy(
    projectRef: string,
    patch: Partial<StoragePostprocessPolicy>,
  ): Promise<StoragePostprocessPolicy> {
    const currentConfig = (await this.loadProjectConfig(projectRef)) ?? {};
    const currentPolicy = normalizeStoragePostprocessPolicy(currentConfig.storage_postprocess);
    const nextPolicy = normalizeStoragePostprocessPolicy({
      ...currentPolicy,
      ...patch,
    });
    const mergedConfig = {
      ...currentConfig,
      storage_postprocess: nextPolicy,
    };
    if (this.deps.updateProjectConfig) {
      await this.deps.updateProjectConfig(projectRef, mergedConfig);
    } else {
      await projectRepository.updateConfig(projectRef, mergedConfig);
    }
    this.policyCache.set(projectRef, { policy: nextPolicy, expiresAt: Date.now() + 10_000 });
    return nextPolicy;
  }

  private async enqueueTenantPgmq(projectRef: string, payload: Record<string, unknown>): Promise<void> {
    if (this.deps.enqueuePgmq) {
      await this.deps.enqueuePgmq(projectRef, payload);
      return;
    }
    try {
      const dbName = await resolveDbName(projectRef);
      const tenantDb = getProjectDb(dbName);
      await tenantDb`SELECT pgmq.create('supacloud_internal_storage_postprocess')`;
      await tenantDb`SELECT pgmq.send('supacloud_internal_storage_postprocess', ${JSON.stringify(payload)}::text::jsonb)`;
    } catch {
      // Optional tenant PGMQ queue; control-plane job table still drives execution.
    }
  }

  async onObjectUploaded(
    projectRef: string,
    input: {
      bucket: string;
      objectPath: string;
      declaredMime?: string | null;
      sizeBytes?: number | null;
      version?: string | null;
    },
  ): Promise<StoragePostprocessJobRow | null> {
    if (!input.bucket || input.bucket.startsWith(".supacloud_")) {
      return null;
    }
    let policy: StoragePostprocessPolicy;
    try {
      policy = await this.getPolicy(projectRef);
    } catch {
      return null;
    }
    if (!policy.enabled) {
      return null;
    }
    if (policy.buckets.length > 0 && !policy.buckets.includes(input.bucket)) {
      return null;
    }

    try {
      if (input.sizeBytes != null && input.sizeBytes > policy.max_file_bytes) {
        const [skippedRow] = await this.db`
          INSERT INTO storage_postprocess_jobs (
            project_ref, bucket_id, object_path, object_version,
            status, security_status, declared_mime, size_bytes, last_error, completed_at
          ) VALUES (
            ${projectRef}, ${input.bucket}, ${input.objectPath}, ${input.version ?? null},
            'completed', 'clean', ${input.declaredMime ?? null}, ${input.sizeBytes},
            'Skipped post-processing: object exceeds max_file_bytes', NOW()
          )
          RETURNING *
        `;
        return skippedRow ? mapJobRow(skippedRow as Record<string, unknown>) : null;
      }

      const [row] = await this.db`
        INSERT INTO storage_postprocess_jobs (
          project_ref, bucket_id, object_path, object_version,
          status, security_status, declared_mime, size_bytes, max_attempts
        ) VALUES (
          ${projectRef}, ${input.bucket}, ${input.objectPath}, ${input.version ?? null},
          'pending', 'pending', ${input.declaredMime ?? null}, ${input.sizeBytes ?? null}, 3
        )
        RETURNING *
      `;
      if (!row) return null;
      const job = mapJobRow(row as Record<string, unknown>);
      await this.enqueueTenantPgmq(projectRef, {
        job_id: job.id,
        bucket: job.bucket_id,
        object_path: job.object_path,
        declared_mime: job.declared_mime,
      });
      return job;
    } catch (error: unknown) {
      logger.warn("[StoragePostprocess] Failed to record upload postprocess job", {
        projectRef,
        bucket: input.bucket,
        objectPath: input.objectPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async isObjectQuarantined(
    projectRef: string,
    bucket: string,
    objectPath: string,
  ): Promise<{ quarantined: boolean; status?: string; reason?: string }> {
    if (!bucket || bucket.startsWith(".supacloud_")) {
      return { quarantined: false };
    }
    let policy: StoragePostprocessPolicy;
    try {
      policy = await this.getPolicy(projectRef);
    } catch {
      return { quarantined: false };
    }
    if (!policy.enabled) {
      return { quarantined: false };
    }
    if (policy.buckets.length > 0 && !policy.buckets.includes(bucket)) {
      return { quarantined: false };
    }

    try {
      const [row] = await this.db`
        SELECT security_status, last_error
        FROM storage_postprocess_jobs
        WHERE project_ref = ${projectRef}
          AND bucket_id = ${bucket}
          AND object_path = ${objectPath}
        ORDER BY created_at DESC
        LIMIT 1
      `;
      if (!row) return { quarantined: false };
      const sec = String(row.security_status);
      if (sec === "quarantined" || sec === "rejected") {
        return {
          quarantined: true,
          status: sec,
          reason: row.last_error ? String(row.last_error) : "Object quarantined by upload security policy",
        };
      }
      if (policy.quarantine_until_clean && sec === "pending") {
        return {
          quarantined: true,
          status: "pending",
          reason: "Object is awaiting asynchronous security verification",
        };
      }
      return { quarantined: false };
    } catch {
      return { quarantined: false };
    }
  }

  async resolveReadySidecar(
    projectRef: string,
    bucket: string,
    objectPath: string,
    acceptHeader?: string,
    expectedVersion?: string | null,
  ): Promise<{
    sidecarBucket: typeof SIDECAR_BUCKET;
    sidecarPath: string;
    contentType: string;
    format: SidecarFormat;
  } | null> {
    if (!acceptHeader || !bucket || bucket.startsWith(".supacloud_")) {
      return null;
    }
    const lowerAccept = acceptHeader.toLowerCase();
    const acceptsAvif = lowerAccept.includes("image/avif");
    const acceptsWebp = lowerAccept.includes("image/webp");
    if (!acceptsAvif && !acceptsWebp) {
      return null;
    }

    let policy: StoragePostprocessPolicy;
    try {
      policy = await this.getPolicy(projectRef);
    } catch {
      return null;
    }
    if (!policy.enabled || policy.generate_sidecars.length === 0) {
      return null;
    }
    if (policy.buckets.length > 0 && !policy.buckets.includes(bucket)) {
      return null;
    }

    try {
      const [row] = await this.db`
        SELECT sidecars, object_version, status, security_status
        FROM storage_postprocess_jobs
        WHERE project_ref = ${projectRef}
          AND bucket_id = ${bucket}
          AND object_path = ${objectPath}
        ORDER BY created_at DESC
        LIMIT 1
      `;
      if (!row) return null;
      if (row.status != null && row.status !== "completed") return null;
      if (row.security_status != null && row.security_status !== "clean") return null;
      if (
        expectedVersion
        && row.object_version != null
        && String(row.object_version) !== String(expectedVersion)
      ) {
        return null;
      }
      const sidecars = parseSidecars(row.sidecars);
      const preferredOrder: SidecarFormat[] = [];
      if (acceptsAvif) preferredOrder.push("avif");
      if (acceptsWebp) preferredOrder.push("webp");
      for (const fmt of preferredOrder) {
        const hit = sidecars.find((entry) => entry.format === fmt);
        if (hit) {
          return {
            sidecarBucket: SIDECAR_BUCKET,
            sidecarPath: hit.path,
            contentType: hit.content_type,
            format: fmt,
          };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  async claimNextJobs(limit = 4): Promise<StoragePostprocessJobRow[]> {
    const safeLimit = Math.max(1, Math.min(32, limit));
    const rows = await this.db`
      UPDATE storage_postprocess_jobs
      SET status = 'processing',
          attempts = attempts + 1,
          updated_at = NOW()
      WHERE id IN (
        SELECT id
        FROM storage_postprocess_jobs
        WHERE status = 'pending'
          AND attempts < max_attempts
        ORDER BY created_at ASC
        LIMIT ${safeLimit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *
    `;
    return (rows as Record<string, unknown>[]).map(mapJobRow);
  }

  private async downloadBytes(projectRef: string, bucket: string, objectPath: string): Promise<Uint8Array | null> {
    if (this.deps.downloadObject) {
      return await this.deps.downloadObject(projectRef, bucket, objectPath);
    }
    const response = await StorageService.getDownloadResponse(projectRef, bucket, objectPath);
    if (!response || !response.ok) return null;
    return new Uint8Array(await response.arrayBuffer());
  }

  private async uploadBytes(
    projectRef: string,
    bucket: string,
    objectPath: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<boolean> {
    if (this.deps.uploadObject) {
      return await this.deps.uploadObject(projectRef, bucket, objectPath, bytes, contentType);
    }
    return await StorageService.uploadFile(projectRef, bucket, objectPath, bytes, contentType);
  }

  private async encodeImageSidecar(
    bytes: Uint8Array,
    format: SidecarFormat,
    quality: number,
  ): Promise<ProcessedImage> {
    if (this.deps.processImage) {
      return await this.deps.processImage(bytes, format, quality);
    }
    const res = await runImageTransform(
      { format, quality },
      { bytes: new Uint8Array(bytes).buffer, contentType: "application/octet-stream" },
    );
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Image sidecar transform failed (${res.status})`);
    }
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get("content-type") || `image/${format}`,
    };
  }

  private async defaultRegisterArtifacts(
    projectRef: string,
    input: {
      bucketId: string;
      objectPath: string;
      sha256: string;
      sizeBytes: number;
      mimeType: string;
      sidecars: StorageSidecarEntry[];
      mediaMetadata: Record<string, unknown>;
    },
  ): Promise<string[]> {
    if (this.deps.registerArtifact) {
      return await this.deps.registerArtifact(projectRef, input);
    }
    try {
      const dbName = await resolveDbName(projectRef);
      const tenantDb = getProjectDb(dbName);
      const primaryId = randomUUID();
      const [registered] = await tenantDb`
        SELECT public.supacloud_artifact_register(${JSON.stringify({
          artifactId: primaryId,
          bucketId: input.bucketId,
          objectPath: input.objectPath,
          artifactType: "storage_object",
          sha256: input.sha256,
          sizeBytes: input.sizeBytes,
          mimeType: input.mimeType,
          metadata: {
            ...input.mediaMetadata,
            ...(input.sidecars.length > 0 ? { sidecars: input.sidecars } : {}),
          },
        })}::text::jsonb) AS snapshot
      `;
      if (!registered) return [];
      return [primaryId];
    } catch {
      // Artifact module optional per tenant; sidecar metadata remains on job row.
      return [];
    }
  }

  private static detectMediaKindFromUpload(
    bytes: Uint8Array,
    mime?: string | null,
    ext?: string | null,
  ): "pdf" | "video" | null {
    const normMime = mime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const normExt = ext?.trim().toLowerCase() ?? "";
    if (
      normMime === "application/pdf"
      || normExt === "pdf"
      || (bytes.byteLength >= 5
        && bytes[0] === 0x25
        && bytes[1] === 0x50
        && bytes[2] === 0x44
        && bytes[3] === 0x46
        && bytes[4] === 0x2d)
    ) {
      return "pdf";
    }
    const videoExts = new Set(["3gp", "avi", "flv", "m4v", "mkv", "mov", "mp4", "mpeg", "mpg", "ogv", "ts", "webm", "wmv"]);
    if (normMime.startsWith("video/") || videoExts.has(normExt)) {
      return "video";
    }
    if (
      (bytes.byteLength >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
      || (bytes.byteLength >= 4 && bytes[0] === 0x46 && bytes[1] === 0x4c && bytes[2] === 0x56 && bytes[3] === 0x01)
      || (bytes.byteLength >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x41 && bytes[9] === 0x56 && bytes[10] === 0x49 && bytes[11] === 0x20)
      || (bytes.byteLength >= 12
        && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70)
    ) {
      const brand = bytes.byteLength >= 12
        ? String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!)
        : "";
      if (
        !brand
        || ["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "M4V ", "M4VH", "M4VP", "qt  ", "avc1", "3gp4", "3gp5", "3gp6", "3g2a", "dash", "msnv", "mp71", "f4v "].includes(brand)
      ) {
        return "video";
      }
    }
    return null;
  }

  private async extractMediaInfo(
    bytes: Uint8Array,
    detectedMime: string | null,
    detectedExt: string | null,
    options: {
      extractMediaMetadata?: boolean;
      extractVideoCover?: boolean;
      extractPdfCover?: boolean;
      sidecarQuality?: number;
    } = {},
  ): Promise<{ metadata: Record<string, unknown>; cover: ProcessedImage | null }> {
    const metadata: Record<string, unknown> = {};
    let cover: ProcessedImage | null = null;
    const kind = StoragePostprocessService.detectMediaKindFromUpload(bytes, detectedMime, detectedExt);
    const extractCover =
      (kind === "video" && Boolean(options.extractVideoCover)) ||
      (kind === "pdf" && Boolean(options.extractPdfCover));
    const coverTransform = buildImageTransformRequest({
      format: "webp",
      maxWidth: 640,
      quality: options.sidecarQuality ?? DEFAULT_STORAGE_POSTPROCESS_POLICY.sidecar_quality,
    });

    if (this.deps.inspectMedia) {
      const inspected = await this.deps.inspectMedia(bytes, detectedMime ?? undefined, detectedExt ?? undefined);
      if (inspected) Object.assign(metadata, inspected);
    }

    if (extractCover && this.deps.renderCover) {
      const rendered = await this.deps.renderCover(bytes).catch(() => null);
      if (rendered) {
        cover = { bytes: rendered, contentType: "image/png" };
      }
    }

    if (kind === "pdf") {
      if (!metadata.kind) metadata.kind = "pdf";
      if (extractCover && !cover) {
        try {
          const res = await runPdfPageTransform(bytes, 1, 150, coverTransform);
          if (res.ok) {
            const pageCountHeader = Number(res.headers.get("x-pdf-page-count"));
            if (Number.isInteger(pageCountHeader) && pageCountHeader >= 1 && typeof metadata.pages !== "number") {
              metadata.pages = pageCountHeader;
            }
            cover = {
              bytes: new Uint8Array(await res.arrayBuffer()),
              contentType: res.headers.get("content-type")?.split(";")[0]?.trim() || "image/webp",
            };
          } else {
            await res.body?.cancel();
          }
        } catch {
          // image-gateway or pdfium unavailable in host environment
        }
      }
      if (!this.deps.inspectMedia && (options.extractMediaMetadata ?? true) && typeof metadata.pages !== "number") {
        try {
          const res = await runPdfMetaTransform(bytes);
          if (res.ok) {
            const pdfInfo = (await res.json()) as { pages?: number };
            metadata.kind = "pdf";
            if (typeof pdfInfo.pages === "number") metadata.pages = pdfInfo.pages;
          } else {
            await res.body?.cancel();
          }
        } catch {
          // image-gateway or pdfinfo/pdfium unavailable in host environment
        }
      }
    } else if (kind === "video") {
      if (!metadata.kind) metadata.kind = "video";
      if (!this.deps.inspectMedia && (options.extractMediaMetadata ?? true)) {
        try {
          const res = await runVideoMetaTransform(bytes, detectedMime ?? "video/mp4");
          if (res.ok) {
            const videoInfo = (await res.json()) as Record<string, unknown>;
            metadata.kind = "video";
            Object.assign(metadata, videoInfo);
          } else {
            await res.body?.cancel();
          }
        } catch {
          // image-gateway or ffprobe unavailable in host environment
        }
      }
      if (extractCover && !cover) {
        try {
          const res = await runVideoFrameTransform(bytes, detectedMime ?? "video/mp4", 1, coverTransform);
          if (res.ok) {
            const durationHeader = Number(res.headers.get("x-video-duration"));
            const widthHeader = Number(res.headers.get("x-video-width"));
            const heightHeader = Number(res.headers.get("x-video-height"));
            if (Number.isFinite(durationHeader) && durationHeader >= 0 && metadata.duration === undefined) {
              metadata.duration = durationHeader;
            }
            if (Number.isInteger(widthHeader) && widthHeader > 0 && metadata.width === undefined) {
              metadata.width = widthHeader;
            }
            if (Number.isInteger(heightHeader) && heightHeader > 0 && metadata.height === undefined) {
              metadata.height = heightHeader;
            }
            cover = {
              bytes: new Uint8Array(await res.arrayBuffer()),
              contentType: res.headers.get("content-type")?.split(";")[0]?.trim() || "image/webp",
            };
          } else {
            await res.body?.cancel();
          }
        } catch {
          cover = null;
        }
      }
    }

    return { metadata, cover };
  }

  async processJob(job: StoragePostprocessJobRow): Promise<StoragePostprocessJobRow> {
    try {
      const policy = await this.getPolicy(job.project_ref);
      const bytes = await this.downloadBytes(job.project_ref, job.bucket_id, job.object_path);
      if (!bytes) {
        const nextStatus = job.attempts >= job.max_attempts ? "failed" : "pending";
        const [updated] = await this.db`
          UPDATE storage_postprocess_jobs
          SET status = ${nextStatus},
              last_error = 'Failed to read uploaded object bytes',
              updated_at = NOW()
          WHERE id = ${job.id}::uuid
          RETURNING *
        `;
        return updated ? mapJobRow(updated as Record<string, unknown>) : { ...job, status: nextStatus };
      }

      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const securityCheck = await validateUploadSecurityWithRust(bytes, job.declared_mime, {
        strictMagicBytes: policy.strict_magic_bytes,
        blockSvgScripts: policy.block_svg_scripts,
      });

      const detectedMime = securityCheck.detected?.mime ?? job.declared_mime ?? "application/octet-stream";
      const detectedExt = securityCheck.detected?.ext ?? null;
      const scanSummary: Record<string, unknown> = {
        magic: {
          safe: securityCheck.safe,
          detected_mime: securityCheck.detected?.mime ?? null,
          category: securityCheck.detected?.category ?? null,
          code: securityCheck.code ?? null,
          reason: securityCheck.reason ?? null,
        },
      };

      if (!securityCheck.safe) {
        const [quarantined] = await this.db`
          UPDATE storage_postprocess_jobs
          SET status = 'quarantined',
              security_status = 'quarantined',
              detected_mime = ${detectedMime},
              sha256 = ${sha256},
              size_bytes = ${bytes.byteLength},
              scan_result = ${JSON.stringify(scanSummary)}::text::jsonb,
              last_error = ${securityCheck.reason ?? "Blocked by upload security check"},
              completed_at = NOW(),
              updated_at = NOW()
          WHERE id = ${job.id}::uuid
          RETURNING *
        `;
        return quarantined ? mapJobRow(quarantined as Record<string, unknown>) : job;
      }

      if (policy.clamav_enabled) {
        const avResult: ClamAvScanResult = await scanWithClamd(bytes, this.deps.clamdOptions);
        scanSummary.clamav = avResult;
        if (avResult.status === "infected") {
          const reason = `Malware detected: ${avResult.signature ?? "unknown signature"}`;
          const [quarantined] = await this.db`
            UPDATE storage_postprocess_jobs
            SET status = 'quarantined',
                security_status = 'quarantined',
                detected_mime = ${detectedMime},
                sha256 = ${sha256},
                size_bytes = ${bytes.byteLength},
                scan_result = ${JSON.stringify(scanSummary)}::text::jsonb,
                last_error = ${reason},
                completed_at = NOW(),
                updated_at = NOW()
            WHERE id = ${job.id}::uuid
            RETURNING *
          `;
          return quarantined ? mapJobRow(quarantined as Record<string, unknown>) : job;
        }
      }

      const sidecars: StorageSidecarEntry[] = [];
      if (RASTER_SIDECAR_MIMES.has(detectedMime) && policy.generate_sidecars.length > 0) {
        for (const fmt of policy.generate_sidecars) {
          try {
            const processed = await this.encodeImageSidecar(bytes, fmt, policy.sidecar_quality);
            const targetPath = sidecarObjectPath(job.bucket_id, job.object_path, fmt, job.object_version);
            const uploaded = await this.uploadBytes(
              job.project_ref,
              SIDECAR_BUCKET,
              targetPath,
              processed.bytes,
              processed.contentType,
            );
            if (uploaded) {
              sidecars.push({
                format: fmt,
                bucket_id: SIDECAR_BUCKET,
                path: targetPath,
                content_type: processed.contentType,
                size_bytes: processed.bytes.byteLength,
              });
            }
          } catch (error: unknown) {
            logger.warn("[StoragePostprocess] Sidecar generation skipped", {
              projectRef: job.project_ref,
              objectPath: job.object_path,
              format: fmt,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      let mediaMetadata: Record<string, unknown> = {};
      if (
        (policy.extract_media_metadata || policy.extract_video_cover || policy.extract_pdf_cover)
        && (detectedMime.startsWith("video/") || detectedMime === "application/pdf")
      ) {
        const extracted = await this.extractMediaInfo(bytes, detectedMime, detectedExt, {
          extractMediaMetadata: policy.extract_media_metadata,
          extractVideoCover: policy.extract_video_cover,
          extractPdfCover: policy.extract_pdf_cover,
          sidecarQuality: policy.sidecar_quality,
        });
        mediaMetadata = extracted.metadata;
        const shouldSaveCover =
          (detectedMime.startsWith("video/") && policy.extract_video_cover)
          || (detectedMime === "application/pdf" && policy.extract_pdf_cover);
        if (shouldSaveCover && extracted.cover) {
          try {
            const coverProcessed =
              extracted.cover.contentType === "image/webp"
                ? extracted.cover
                : await this.encodeImageSidecar(extracted.cover.bytes, "webp", policy.sidecar_quality);
            const coverPath = sidecarObjectPath(job.bucket_id, job.object_path, "cover.webp", job.object_version);
            const uploaded = await this.uploadBytes(
              job.project_ref,
              SIDECAR_BUCKET,
              coverPath,
              coverProcessed.bytes,
              coverProcessed.contentType,
            );
            if (uploaded) {
              sidecars.push({
                format: "cover.webp",
                bucket_id: SIDECAR_BUCKET,
                path: coverPath,
                content_type: coverProcessed.contentType,
                size_bytes: coverProcessed.bytes.byteLength,
              });
            }
          } catch {
            // Optional media cover encoding failed cleanly
          }
        }
      }

      let artifactIds: string[] = [];
      if (policy.register_artifacts) {
        artifactIds = await this.defaultRegisterArtifacts(job.project_ref, {
          bucketId: job.bucket_id,
          objectPath: job.object_path,
          sha256,
          sizeBytes: bytes.byteLength,
          mimeType: detectedMime,
          sidecars,
          mediaMetadata,
        });
      }

      if (policy.auto_ingest_search_collection) {
        const objExt = extname(job.object_path).toLowerCase();
        if (policy.auto_ingest_extensions.includes(objExt)) {
          try {
            const ingestRes = this.deps.ingestDocument
              ? await this.deps.ingestDocument({
                  projectRef: job.project_ref,
                  collection: policy.auto_ingest_search_collection,
                  bucket: job.bucket_id,
                  path: job.object_path,
                  bytes,
                  declaredMime: detectedMime,
                })
              : await documentIngestService.ingest(job.project_ref, {
                  collection: policy.auto_ingest_search_collection,
                  content_base64: Buffer.from(bytes).toString("base64"),
                  filename: job.object_path,
                  content_type: detectedMime,
                  source_id: `${job.bucket_id}/${job.object_path}`,
                });
            mediaMetadata["auto_ingest"] = {
              collection: policy.auto_ingest_search_collection,
              format: ingestRes.format,
              embedded_chunks: ingestRes.embedded_chunks,
              skipped_chunks: ingestRes.skipped_chunks,
            };
          } catch (error: unknown) {
            logger.warn("[StoragePostprocess] Auto-ingest to search skipped", {
              projectRef: job.project_ref,
              objectPath: job.object_path,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      const [completed] = await this.db`
        UPDATE storage_postprocess_jobs
        SET status = 'completed',
            security_status = 'clean',
            detected_mime = ${detectedMime},
            sha256 = ${sha256},
            size_bytes = ${bytes.byteLength},
            scan_result = ${JSON.stringify(scanSummary)}::text::jsonb,
            sidecars = ${JSON.stringify(sidecars)}::text::jsonb,
            media_metadata = ${JSON.stringify(mediaMetadata)}::text::jsonb,
            artifact_ids = ${JSON.stringify(artifactIds)}::text::jsonb,
            last_error = NULL,
            completed_at = NOW(),
            updated_at = NOW()
        WHERE id = ${job.id}::uuid
        RETURNING *
      `;
      return completed ? mapJobRow(completed as Record<string, unknown>) : { ...job, status: "completed", security_status: "clean" };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const nextStatus = job.attempts >= job.max_attempts ? "failed" : "pending";
      const [errored] = await this.db`
        UPDATE storage_postprocess_jobs
        SET status = ${nextStatus},
            last_error = ${msg.slice(0, 1000)},
            updated_at = NOW()
        WHERE id = ${job.id}::uuid
        RETURNING *
      `;
      return errored ? mapJobRow(errored as Record<string, unknown>) : { ...job, status: nextStatus, last_error: msg };
    }
  }

  async listJobs(
    projectRef: string,
    options: { status?: string; limit?: number } = {},
  ): Promise<StoragePostprocessJobRow[]> {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const rows = options.status
      ? await this.db`
          SELECT * FROM storage_postprocess_jobs
          WHERE project_ref = ${projectRef} AND status = ${options.status}
          ORDER BY created_at DESC
          LIMIT ${limit}
        `
      : await this.db`
          SELECT * FROM storage_postprocess_jobs
          WHERE project_ref = ${projectRef}
          ORDER BY created_at DESC
          LIMIT ${limit}
        `;
    return (rows as Record<string, unknown>[]).map(mapJobRow);
  }

  async listQuarantined(projectRef: string, limit = 50): Promise<StoragePostprocessJobRow[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const rows = await this.db`
      SELECT * FROM storage_postprocess_jobs
      WHERE project_ref = ${projectRef}
        AND (security_status IN ('quarantined', 'rejected') OR status = 'quarantined')
      ORDER BY created_at DESC
      LIMIT ${safeLimit}
    `;
    return (rows as Record<string, unknown>[]).map(mapJobRow);
  }

  async retryJob(projectRef: string, jobId: string): Promise<StoragePostprocessJobRow | null> {
    const [row] = await this.db`
      UPDATE storage_postprocess_jobs
      SET status = 'pending',
          security_status = 'pending',
          attempts = 0,
          last_error = NULL,
          completed_at = NULL,
          updated_at = NOW()
      WHERE id = ${jobId}::uuid
        AND project_ref = ${projectRef}
      RETURNING *
    `;
    return row ? mapJobRow(row as Record<string, unknown>) : null;
  }

  async releaseQuarantine(projectRef: string, jobId: string): Promise<StoragePostprocessJobRow | null> {
    const [row] = await this.db`
      UPDATE storage_postprocess_jobs
      SET status = 'completed',
          security_status = 'clean',
          last_error = NULL,
          completed_at = COALESCE(completed_at, NOW()),
          updated_at = NOW()
      WHERE id = ${jobId}::uuid
        AND project_ref = ${projectRef}
      RETURNING *
    `;
    return row ? mapJobRow(row as Record<string, unknown>) : null;
  }
}

export const storagePostprocessService = new StoragePostprocessService();
