import { config } from "../config";
import { parseFileSizeLimit } from "../routes/storage-compat.helpers";
import { projectService } from "./index";
import {
  ensureRuntimePlatformKnobsFresh,
  getCachedRuntimePlatformKnobs,
} from "./platform-settings.service";

const DEFAULT_TUS_MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const PROJECT_LIMIT_CACHE_TTL_MS = 5_000;

interface CachedProjectLimitEntry {
  limitBytes: number | null;
  expiresAt: number;
}

const projectLimitCache = new Map<string, CachedProjectLimitEntry>();
const projectLimitTestOverrides = new Map<string, number | null>();

function isUnitTestBypass(): boolean {
  return process.env.BUN_ENV === "test" || process.env.NODE_ENV === "test";
}

export function getOneShotPlatformMaxBytes(): number {
  ensureRuntimePlatformKnobsFresh();
  const knobs = getCachedRuntimePlatformKnobs();
  return Math.min(knobs.storageUploadMaxBytes, config.maxRequestBodySize);
}

export function getTusPlatformMaxBytes(): number {
  ensureRuntimePlatformKnobsFresh();
  const knobs = getCachedRuntimePlatformKnobs();
  return knobs.tusMaxSizeBytes;
}

export function getTusMaxChunkBytes(): number {
  const parsedChunk = parseFileSizeLimit(process.env.TUS_MAX_CHUNK_SIZE);
  const requestedChunk = parsedChunk ?? DEFAULT_TUS_MAX_CHUNK_BYTES;
  return Math.min(getTusPlatformMaxBytes(), requestedChunk);
}

export function getPlatformStorageCeilingBytes(): number {
  return Math.max(getOneShotPlatformMaxBytes(), getTusPlatformMaxBytes());
}

export function invalidateProjectStorageLimitCache(ref?: string): void {
  if (ref === undefined) {
    projectLimitCache.clear();
    return;
  }
  projectLimitCache.delete(ref);
}

export function primeProjectStorageLimitCache(
  ref: string,
  limitBytes: number | null,
): void {
  if (!ref) return;
  projectLimitCache.set(ref, {
    limitBytes,
    expiresAt: Date.now() + PROJECT_LIMIT_CACHE_TTL_MS,
  });
}

export function setProjectStorageLimitOverrideForTests(
  ref: string,
  limitBytes: number | null,
): void {
  projectLimitTestOverrides.set(ref, limitBytes);
}

export function clearProjectStorageLimitOverridesForTests(): void {
  projectLimitTestOverrides.clear();
  projectLimitCache.clear();
}

export async function getProjectCustomStorageLimitBytes(
  ref: string,
): Promise<number | null> {
  if (!ref) return null;
  if (projectLimitTestOverrides.has(ref)) {
    return projectLimitTestOverrides.get(ref) ?? null;
  }

  const now = Date.now();
  const cached = projectLimitCache.get(ref);
  if (cached && cached.expiresAt > now) {
    return cached.limitBytes;
  }

  if (isUnitTestBypass()) {
    return null;
  }

  const settings = await projectService.getProjectSettings(ref).catch(() => null);
  const storageRaw =
    settings && typeof settings.storage === "object" && settings.storage !== null
      ? (settings.storage as Record<string, unknown>)
      : null;
  const rawValue = storageRaw
    ? (storageRaw.fileSizeLimit ?? storageRaw.file_size_limit)
    : null;
  const parsed = parseFileSizeLimit(rawValue);
  projectLimitCache.set(ref, {
    limitBytes: parsed,
    expiresAt: now + PROJECT_LIMIT_CACHE_TTL_MS,
  });
  return parsed;
}

export interface EffectiveObjectUploadLimit {
  effectiveMaxBytes: number;
  bucketMaxBytes: number | null;
  projectMaxBytes: number | null;
  platformMaxBytes: number;
}

export async function resolveEffectiveObjectUploadLimitBytes(options: {
  ref: string;
  bucketLimit?: unknown;
  protocol: "oneshot" | "tus";
}): Promise<EffectiveObjectUploadLimit> {
  const platformMaxBytes =
    options.protocol === "tus"
      ? getTusPlatformMaxBytes()
      : getOneShotPlatformMaxBytes();
  const projectMaxBytes = await getProjectCustomStorageLimitBytes(options.ref);
  const bucketMaxBytes = parseFileSizeLimit(options.bucketLimit);

  let effectiveMaxBytes = platformMaxBytes;
  if (projectMaxBytes !== null) {
    effectiveMaxBytes = Math.min(effectiveMaxBytes, projectMaxBytes);
  }
  if (bucketMaxBytes !== null) {
    effectiveMaxBytes = Math.min(effectiveMaxBytes, bucketMaxBytes);
  }

  return {
    effectiveMaxBytes,
    bucketMaxBytes,
    projectMaxBytes,
    platformMaxBytes,
  };
}
