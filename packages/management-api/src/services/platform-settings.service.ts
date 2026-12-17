import type { SQL } from "bun";
import { config } from "../config";
import { sql } from "../db";
import { DEFAULT_STORAGE_UPLOAD_MAX_BYTES, parseFileSizeLimit } from "../routes/storage-compat.helpers";
import { decryptSecretIfNeeded, encryptSecretIfNeeded } from "../utils/secret-crypto";
import {
  RootTrustAnchorImmutableError,
  isMaskedPlatformSecret,
  isRootTrustAnchorPlatformKey,
  isSensitivePlatformSetting,
} from "../utils/platform-setting-secrets";

const MASKED_SECRET = "********";
const RUNTIME_KNOBS_TTL_MS = 30_000;

type StoredPlatformSetting = {
  key: string;
  value: string;
  description: string | null;
  is_secret: boolean;
  updated_at: string | Date;
};

export type PlatformSettingInput = {
  key: string;
  value: string;
  description?: string | null;
  is_secret?: boolean;
};

export type SafePlatformSetting = Omit<StoredPlatformSetting, "value"> & {
  value: string;
  configured: boolean;
};

export interface EffectiveRuntimePlatformKnobs {
  managementApiRateLimitWindowMs: number;
  managementApiRateLimitMax: number;
  managementApiWriteRateLimitMax: number;
  managementApiRateLimitDisabled: boolean;
  rateLimitPasswordPerMinute: number;
  rateLimitSignupPerMinute: number;
  rateLimitRefreshPerMinute: number;
  rateLimitApiPerMinute: number;
  minDiskGb: number;
  autoGcEnabled: boolean;
  autoGcKeepLatest: number;
  autoGcMaxAgeDays: number;
  autoGcLowDiskKeepLatest: number;
  autoGcLowDiskMaxAgeDays: number;
  autoCertRenewEnabled: boolean;
  storageUploadMaxBytes: number;
  tusMaxSizeBytes: number;
  logLevel: string;
  corsOrigins: string;
}

const RUNTIME_KNOB_ALIASES: Readonly<Record<string, keyof EffectiveRuntimePlatformKnobs>> = {
  management_api_rate_limit_window_ms: "managementApiRateLimitWindowMs",
  management_api_rate_limit_max: "managementApiRateLimitMax",
  management_api_write_rate_limit_max: "managementApiWriteRateLimitMax",
  management_api_rate_limit_disabled: "managementApiRateLimitDisabled",
  rate_limit_password_per_minute: "rateLimitPasswordPerMinute",
  supacloud_rate_limit_password_per_minute: "rateLimitPasswordPerMinute",
  rate_limit_signup_per_minute: "rateLimitSignupPerMinute",
  supacloud_rate_limit_signup_per_minute: "rateLimitSignupPerMinute",
  rate_limit_refresh_per_minute: "rateLimitRefreshPerMinute",
  supacloud_rate_limit_refresh_per_minute: "rateLimitRefreshPerMinute",
  rate_limit_api_per_minute: "rateLimitApiPerMinute",
  supacloud_rate_limit_api_per_minute: "rateLimitApiPerMinute",
  min_disk_gb: "minDiskGb",
  auto_gc_enabled: "autoGcEnabled",
  auto_gc_keep_latest: "autoGcKeepLatest",
  auto_gc_max_age_days: "autoGcMaxAgeDays",
  auto_gc_low_disk_keep_latest: "autoGcLowDiskKeepLatest",
  auto_gc_low_disk_max_age_days: "autoGcLowDiskMaxAgeDays",
  auto_cert_renew_enabled: "autoCertRenewEnabled",
  storage_upload_max_bytes: "storageUploadMaxBytes",
  storage_max_file_size_bytes: "storageUploadMaxBytes",
  tus_max_size: "tusMaxSizeBytes",
  tus_max_size_bytes: "tusMaxSizeBytes",
  log_level: "logLevel",
  cors_origins: "corsOrigins",
};

const INITIAL_CONFIG_DEFAULTS = {
  rateLimitPasswordPerMinute: config.rateLimitPasswordPerMinute,
  rateLimitSignupPerMinute: config.rateLimitSignupPerMinute,
  rateLimitRefreshPerMinute: config.rateLimitRefreshPerMinute,
  rateLimitApiPerMinute: config.rateLimitApiPerMinute,
  minDiskGb: config.minDiskGb,
  logLevel: config.logLevel,
  corsOrigins: config.corsOrigins,
};

function positiveIntOrFallback(raw: string | undefined, fallback: number, min = 1, max = 10_000_000): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function nonNegativeIntOrFallback(raw: string | undefined, fallback: number, max = 3650): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > max) return fallback;
  return parsed;
}

function boolOrFallback(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return fallback;
}

function byteSizeOrFallback(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = parseFileSizeLimit(raw);
  return parsed !== null ? parsed : fallback;
}

function buildEnvDefaultRuntimeKnobs(): EffectiveRuntimePlatformKnobs {
  const storageUploadMaxBytes = byteSizeOrFallback(
    process.env.STORAGE_UPLOAD_MAX_BYTES,
    DEFAULT_STORAGE_UPLOAD_MAX_BYTES,
  );
  const tusMaxSizeBytes = byteSizeOrFallback(
    process.env.TUS_MAX_SIZE,
    storageUploadMaxBytes,
  );
  return {
    managementApiRateLimitWindowMs: positiveIntOrFallback(
      process.env.MANAGEMENT_API_RATE_LIMIT_WINDOW_MS,
      60_000,
      1_000,
      3_600_000,
    ),
    managementApiRateLimitMax: positiveIntOrFallback(
      process.env.MANAGEMENT_API_RATE_LIMIT_MAX,
      600,
      1,
      1_000_000,
    ),
    managementApiWriteRateLimitMax: positiveIntOrFallback(
      process.env.MANAGEMENT_API_WRITE_RATE_LIMIT_MAX,
      120,
      1,
      1_000_000,
    ),
    managementApiRateLimitDisabled: boolOrFallback(
      process.env.MANAGEMENT_API_RATE_LIMIT_DISABLED,
      false,
    ),
    rateLimitPasswordPerMinute: INITIAL_CONFIG_DEFAULTS.rateLimitPasswordPerMinute,
    rateLimitSignupPerMinute: INITIAL_CONFIG_DEFAULTS.rateLimitSignupPerMinute,
    rateLimitRefreshPerMinute: INITIAL_CONFIG_DEFAULTS.rateLimitRefreshPerMinute,
    rateLimitApiPerMinute: INITIAL_CONFIG_DEFAULTS.rateLimitApiPerMinute,
    minDiskGb: INITIAL_CONFIG_DEFAULTS.minDiskGb,
    autoGcEnabled: boolOrFallback(process.env.SUPACLOUD_AUTO_GC_ENABLED, true),
    autoGcKeepLatest: positiveIntOrFallback(process.env.SUPACLOUD_AUTO_GC_KEEP_LATEST, 3, 1, 100),
    autoGcMaxAgeDays: positiveIntOrFallback(process.env.SUPACLOUD_AUTO_GC_MAX_AGE_DAYS, 14, 1, 3650),
    autoGcLowDiskKeepLatest: positiveIntOrFallback(
      process.env.SUPACLOUD_AUTO_GC_LOW_DISK_KEEP_LATEST,
      1,
      1,
      100,
    ),
    autoGcLowDiskMaxAgeDays: nonNegativeIntOrFallback(
      process.env.SUPACLOUD_AUTO_GC_LOW_DISK_MAX_AGE_DAYS,
      1,
      3650,
    ),
    autoCertRenewEnabled: boolOrFallback(process.env.SUPACLOUD_AUTO_CERT_RENEW_ENABLED, true),
    storageUploadMaxBytes,
    tusMaxSizeBytes,
    logLevel: INITIAL_CONFIG_DEFAULTS.logLevel,
    corsOrigins: INITIAL_CONFIG_DEFAULTS.corsOrigins,
  };
}

const runtimeOverrides = new Map<string, string>();
let cachedRuntimeKnobs: EffectiveRuntimePlatformKnobs = buildEnvDefaultRuntimeKnobs();
let lastRuntimeRefreshAt = 0;
let inflightRuntimeRefresh: Promise<EffectiveRuntimePlatformKnobs> | null = null;

function syncMutableConfigFromKnobs(knobs: EffectiveRuntimePlatformKnobs): void {
  config.rateLimitPasswordPerMinute = knobs.rateLimitPasswordPerMinute;
  config.rateLimitSignupPerMinute = knobs.rateLimitSignupPerMinute;
  config.rateLimitRefreshPerMinute = knobs.rateLimitRefreshPerMinute;
  config.rateLimitApiPerMinute = knobs.rateLimitApiPerMinute;
  config.minDiskGb = knobs.minDiskGb;
  config.logLevel = knobs.logLevel;
  config.corsOrigins = knobs.corsOrigins;
}

function recomputeEffectiveRuntimeKnobs(): EffectiveRuntimePlatformKnobs {
  const next = buildEnvDefaultRuntimeKnobs();
  for (const [rawKey, rawValue] of runtimeOverrides.entries()) {
    const field = RUNTIME_KNOB_ALIASES[rawKey];
    if (!field) continue;
    switch (field) {
      case "managementApiRateLimitWindowMs":
        next.managementApiRateLimitWindowMs = positiveIntOrFallback(
          rawValue,
          next.managementApiRateLimitWindowMs,
          1_000,
          3_600_000,
        );
        break;
      case "managementApiRateLimitMax":
        next.managementApiRateLimitMax = positiveIntOrFallback(
          rawValue,
          next.managementApiRateLimitMax,
          1,
          1_000_000,
        );
        break;
      case "managementApiWriteRateLimitMax":
        next.managementApiWriteRateLimitMax = positiveIntOrFallback(
          rawValue,
          next.managementApiWriteRateLimitMax,
          1,
          1_000_000,
        );
        break;
      case "managementApiRateLimitDisabled":
        next.managementApiRateLimitDisabled = boolOrFallback(
          rawValue,
          next.managementApiRateLimitDisabled,
        );
        break;
      case "rateLimitPasswordPerMinute":
        next.rateLimitPasswordPerMinute = positiveIntOrFallback(
          rawValue,
          next.rateLimitPasswordPerMinute,
          1,
          100_000,
        );
        break;
      case "rateLimitSignupPerMinute":
        next.rateLimitSignupPerMinute = positiveIntOrFallback(
          rawValue,
          next.rateLimitSignupPerMinute,
          1,
          100_000,
        );
        break;
      case "rateLimitRefreshPerMinute":
        next.rateLimitRefreshPerMinute = positiveIntOrFallback(
          rawValue,
          next.rateLimitRefreshPerMinute,
          1,
          100_000,
        );
        break;
      case "rateLimitApiPerMinute":
        next.rateLimitApiPerMinute = positiveIntOrFallback(
          rawValue,
          next.rateLimitApiPerMinute,
          1,
          1_000_000,
        );
        break;
      case "minDiskGb":
        next.minDiskGb = positiveIntOrFallback(rawValue, next.minDiskGb, 1, 100_000);
        break;
      case "autoGcEnabled":
        next.autoGcEnabled = boolOrFallback(rawValue, next.autoGcEnabled);
        break;
      case "autoGcKeepLatest":
        next.autoGcKeepLatest = positiveIntOrFallback(rawValue, next.autoGcKeepLatest, 1, 100);
        break;
      case "autoGcMaxAgeDays":
        next.autoGcMaxAgeDays = positiveIntOrFallback(rawValue, next.autoGcMaxAgeDays, 1, 3650);
        break;
      case "autoGcLowDiskKeepLatest":
        next.autoGcLowDiskKeepLatest = positiveIntOrFallback(
          rawValue,
          next.autoGcLowDiskKeepLatest,
          1,
          100,
        );
        break;
      case "autoGcLowDiskMaxAgeDays":
        next.autoGcLowDiskMaxAgeDays = nonNegativeIntOrFallback(
          rawValue,
          next.autoGcLowDiskMaxAgeDays,
          3650,
        );
        break;
      case "autoCertRenewEnabled":
        next.autoCertRenewEnabled = boolOrFallback(rawValue, next.autoCertRenewEnabled);
        break;
      case "storageUploadMaxBytes": {
        const parsed = byteSizeOrFallback(rawValue, next.storageUploadMaxBytes);
        next.storageUploadMaxBytes = parsed;
        if (
          !runtimeOverrides.has("tus_max_size") &&
          !runtimeOverrides.has("tus_max_size_bytes") &&
          (process.env.TUS_MAX_SIZE === undefined || process.env.TUS_MAX_SIZE.trim() === "")
        ) {
          next.tusMaxSizeBytes = parsed;
        }
        break;
      }
      case "tusMaxSizeBytes":
        next.tusMaxSizeBytes = byteSizeOrFallback(rawValue, next.tusMaxSizeBytes);
        break;
      case "logLevel":
        if (rawValue.trim()) next.logLevel = rawValue.trim();
        break;
      case "corsOrigins":
        next.corsOrigins = rawValue.trim();
        break;
    }
  }
  cachedRuntimeKnobs = next;
  syncMutableConfigFromKnobs(next);
  return next;
}

export function getCachedRuntimePlatformKnobs(): EffectiveRuntimePlatformKnobs {
  return cachedRuntimeKnobs;
}

export async function refreshRuntimePlatformKnobs(): Promise<EffectiveRuntimePlatformKnobs> {
  if (inflightRuntimeRefresh) return inflightRuntimeRefresh;
  inflightRuntimeRefresh = (async () => {
    try {
      const rows = await sql`
        SELECT key, value, is_secret
        FROM platform_settings
        ORDER BY key
      ` as Array<Pick<StoredPlatformSetting, "key" | "value" | "is_secret">>;
      runtimeOverrides.clear();
      for (const row of rows) {
        const normalizedKey = row.key.trim().toLowerCase();
        if (!(normalizedKey in RUNTIME_KNOB_ALIASES)) continue;
        const plain = row.is_secret ? decryptSecretIfNeeded(row.value) : row.value;
        runtimeOverrides.set(normalizedKey, plain);
      }
      lastRuntimeRefreshAt = Date.now();
      return recomputeEffectiveRuntimeKnobs();
    } finally {
      inflightRuntimeRefresh = null;
    }
  })();
  return inflightRuntimeRefresh;
}

export function ensureRuntimePlatformKnobsFresh(nowMs = Date.now()): void {
  if (process.env.NODE_ENV === "test" || process.env["BUN_ENV"] === "test") return;
  if (nowMs - lastRuntimeRefreshAt < RUNTIME_KNOBS_TTL_MS || inflightRuntimeRefresh) return;
  lastRuntimeRefreshAt = nowMs;
  void refreshRuntimePlatformKnobs().catch(() => undefined);
}

export function resetRuntimePlatformKnobsForTests(): void {
  runtimeOverrides.clear();
  lastRuntimeRefreshAt = 0;
  cachedRuntimeKnobs = recomputeEffectiveRuntimeKnobs();
}

export function setRuntimePlatformKnobsOverrideForTests(
  inputs: readonly PlatformSettingInput[],
): EffectiveRuntimePlatformKnobs {
  applyRuntimeOverridesInline(inputs);
  return cachedRuntimeKnobs;
}

function applyRuntimeOverridesInline(inputs: readonly PlatformSettingInput[]): void {
  let touched = false;
  for (const input of inputs) {
    const normalizedKey = input.key.trim().toLowerCase();
    if (!(normalizedKey in RUNTIME_KNOB_ALIASES)) continue;
    if (isMaskedPlatformSecret(input.value)) continue;
    if (input.value.trim() === "") {
      runtimeOverrides.delete(normalizedKey);
    } else {
      runtimeOverrides.set(normalizedKey, input.value);
    }
    touched = true;
  }
  if (touched) {
    lastRuntimeRefreshAt = Date.now();
    recomputeEffectiveRuntimeKnobs();
  }
}

function safeSetting(row: StoredPlatformSetting): SafePlatformSetting {
  return {
    ...row,
    value: row.is_secret ? MASKED_SECRET : row.value,
    configured: row.is_secret ? Boolean(row.value) : true,
  };
}

async function storedValueForUpdate(
  db: SQL,
  input: PlatformSettingInput,
): Promise<{ value: string; isSecret: boolean }> {
  const [existing] = await db`
    SELECT value, is_secret
    FROM platform_settings
    WHERE key = ${input.key}
    FOR UPDATE
  ` as Array<Pick<StoredPlatformSetting, "value" | "is_secret">>;
  const isSecret = isSensitivePlatformSetting(input.key)
    || input.is_secret === true
    || existing?.is_secret === true;
  if (!isSecret) return { value: input.value, isSecret: false };
  if (isMaskedPlatformSecret(input.value)) {
    if (!existing?.value) throw new Error(`Masked value cannot create platform secret ${input.key}`);
    return { value: encryptSecretIfNeeded(existing.value), isSecret: true };
  }
  return { value: encryptSecretIfNeeded(input.value), isSecret: true };
}

async function upsertSetting(db: SQL, input: PlatformSettingInput): Promise<void> {
  const stored = await storedValueForUpdate(db, input);
  await db`
    INSERT INTO platform_settings (key, value, description, is_secret, updated_at)
    VALUES (${input.key}, ${stored.value}, ${input.description ?? null}, ${stored.isSecret}, NOW())
    ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        description = COALESCE(EXCLUDED.description, platform_settings.description),
        is_secret = platform_settings.is_secret OR EXCLUDED.is_secret,
        updated_at = NOW()
  `;
}

export function assertMutablePlatformSettings(inputs: readonly PlatformSettingInput[]): void {
  for (const input of inputs) {
    if (isRootTrustAnchorPlatformKey(input.key)) {
      throw new RootTrustAnchorImmutableError(input.key);
    }
  }
}

export async function listPlatformSettings(): Promise<SafePlatformSetting[]> {
  const rows = await sql`
    SELECT key, value, description, is_secret, updated_at
    FROM platform_settings
    ORDER BY key
  ` as StoredPlatformSetting[];
  return rows.map(safeSetting);
}

export async function getSafePlatformSetting(key: string): Promise<SafePlatformSetting | null> {
  const [row] = await sql`
    SELECT key, value, description, is_secret, updated_at
    FROM platform_settings
    WHERE key = ${key}
  ` as StoredPlatformSetting[];
  return row ? safeSetting(row) : null;
}

export async function updatePlatformSettings(inputs: PlatformSettingInput[]): Promise<number> {
  assertMutablePlatformSettings(inputs);
  await sql.begin(async (transaction) => {
    for (const input of inputs) await upsertSetting(transaction, input);
  });
  applyRuntimeOverridesInline(inputs);
  return inputs.length;
}

export async function getPlatformSetting(key: string): Promise<string> {
  const [row] = await sql`
    SELECT value, is_secret
    FROM platform_settings
    WHERE key = ${key}
  ` as Array<Pick<StoredPlatformSetting, "value" | "is_secret">>;
  if (!row) return "";
  return row.is_secret ? decryptSecretIfNeeded(row.value) : row.value;
}

export async function getEffectiveRuntimePlatformSettings(): Promise<{
  effective: EffectiveRuntimePlatformKnobs;
  overridden_keys: string[];
}> {
  const effective = await refreshRuntimePlatformKnobs();
  return {
    effective,
    overridden_keys: [...runtimeOverrides.keys()].sort(),
  };
}

export const platformSettingsService = {
  list: listPlatformSettings,
  getSafe: getSafePlatformSetting,
  update: updatePlatformSettings,
  getEffectiveRuntime: getEffectiveRuntimePlatformSettings,
};
