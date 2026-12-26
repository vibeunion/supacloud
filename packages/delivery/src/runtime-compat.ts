import { Type } from "typebox";

const closed = { additionalProperties: false } as const;

export const EDGE_RUNTIME_COMPAT_SCHEMA = "supacloud.edge-runtime-compat.v1" as const;
export const MIN_EDGE_RUNTIME_COMPAT_EPOCH = 2 as const;
export const CURRENT_EDGE_RUNTIME_COMPAT_EPOCH = 2 as const;
/** Default 2-epoch sliding window [N-1, N] clamped to MIN_EDGE_RUNTIME_COMPAT_EPOCH: bumping CURRENT_EDGE_RUNTIME_COMPAT_EPOCH auto-retires epochs < N-1. */
export const EDGE_RUNTIME_COMPAT_SLIDING_WINDOW_EPOCHS = 2 as const;
export const DEFAULT_HOST_MIN_SUPPORTED_COMPAT_EPOCH: number = Math.max(
  MIN_EDGE_RUNTIME_COMPAT_EPOCH,
  CURRENT_EDGE_RUNTIME_COMPAT_EPOCH - (EDGE_RUNTIME_COMPAT_SLIDING_WINDOW_EPOCHS - 1),
);
export const DEFAULT_HOST_MAX_SUPPORTED_COMPAT_EPOCH: number = CURRENT_EDGE_RUNTIME_COMPAT_EPOCH;
export const DEFAULT_HOST_DEPRECATED_BELOW_COMPAT_EPOCH: number = CURRENT_EDGE_RUNTIME_COMPAT_EPOCH;
export const MAX_EDGE_RUNTIME_COMPAT_EPOCH = 1_000_000 as const;

export const EDGE_RUNTIME_COMPAT_FLAGS = [
  "allow_shared_fetch_cache",
  "legacy_follow_redirect_error",
  "legacy_json_response_coercion",
  "strict_fetch_cache_mode",
  "strict_fetch_redirect_error",
  "strict_response_type",
] as const;

export type EdgeRuntimeCompatFlag = (typeof EDGE_RUNTIME_COMPAT_FLAGS)[number];

export type EdgeRuntimeCompatErrorCode =
  | "COMPAT_CONFIG_INVALID"
  | "COMPAT_FLAGS_CONFLICT"
  | "COMPAT_FLAGS_DUPLICATE"
  | "COMPAT_FLAG_UNKNOWN"
  | "COMPAT_EPOCH_TOO_NEW"
  | "COMPAT_EPOCH_RETIRED";

export interface EdgeRuntimeCompatConfig {
  compat_epoch: number;
  compat_flags?: EdgeRuntimeCompatFlag[];
}

export interface DeliveryFunctionRuntimeCompat {
  compatEpoch: number;
  compatFlags?: EdgeRuntimeCompatFlag[];
}

export interface ResolvedEdgeRuntimeCompatFlags {
  readonly strictFetchRedirectError: boolean;
  readonly strictFetchCacheMode: boolean;
  readonly strictResponseType: boolean;
}

export interface EdgeRuntimeCompatWindow {
  readonly minSupportedEpoch: number;
  readonly maxSupportedEpoch: number;
  readonly currentEpoch: number;
  readonly deprecatedBelowEpoch: number | null;
}

export type EdgeRuntimeCompatDeprecationStatus = "current" | "deprecated";

export interface ResolvedEdgeRuntimeCompat {
  readonly compatEpoch: number;
  readonly compatFlags: readonly EdgeRuntimeCompatFlag[];
  readonly explicitEpoch: boolean;
  readonly resolvedFlags: ResolvedEdgeRuntimeCompatFlags;
  readonly deprecationStatus: EdgeRuntimeCompatDeprecationStatus;
  readonly deprecationWarning: string | null;
  readonly fingerprint: string;
}

export type EdgeRuntimeCompatAdmission =
  | {
      readonly status: "compatible";
      readonly resolved: ResolvedEdgeRuntimeCompat;
    }
  | {
      readonly status: "blocked-safely";
      readonly code: EdgeRuntimeCompatErrorCode;
      readonly message: string;
      readonly requestedEpoch: number | null;
      readonly minSupportedEpoch: number;
      readonly maxSupportedEpoch: number;
    };

export interface EdgeRuntimeHostCompatDescriptor {
  readonly schema: typeof EDGE_RUNTIME_COMPAT_SCHEMA;
  readonly min_supported_epoch: number;
  readonly max_supported_epoch: number;
  readonly current_epoch: number;
  readonly deprecated_below_epoch: number | null;
  readonly supported_flags: EdgeRuntimeCompatFlag[];
}

export class EdgeRuntimeCompatError extends Error {
  readonly code: EdgeRuntimeCompatErrorCode;
  readonly requestedEpoch: number | null;

  constructor(
    code: EdgeRuntimeCompatErrorCode,
    message: string,
    requestedEpoch: number | null = null,
  ) {
    super(message);
    this.name = "EdgeRuntimeCompatError";
    this.code = code;
    this.requestedEpoch = requestedEpoch;
  }
}

export const EdgeRuntimeCompatEpochSchema = Type.Integer({
  minimum: 1,
  maximum: MAX_EDGE_RUNTIME_COMPAT_EPOCH,
});

export const EdgeRuntimeCompatFlagSchema = Type.Union([
  Type.Literal("allow_shared_fetch_cache"),
  Type.Literal("legacy_follow_redirect_error"),
  Type.Literal("legacy_json_response_coercion"),
  Type.Literal("strict_fetch_cache_mode"),
  Type.Literal("strict_fetch_redirect_error"),
  Type.Literal("strict_response_type"),
]);

export const EdgeRuntimeCompatConfigSchema = Type.Object({
  compat_epoch: EdgeRuntimeCompatEpochSchema,
  compat_flags: Type.Optional(
    Type.Array(EdgeRuntimeCompatFlagSchema, { maxItems: 32, uniqueItems: true }),
  ),
}, closed);

export const DeliveryFunctionRuntimeCompatSchema = Type.Object({
  compatEpoch: EdgeRuntimeCompatEpochSchema,
  compatFlags: Type.Optional(
    Type.Array(EdgeRuntimeCompatFlagSchema, { maxItems: 32, uniqueItems: true }),
  ),
}, closed);

export const ResolvedEdgeRuntimeCompatFlagsSchema = Type.Object({
  strictFetchRedirectError: Type.Boolean(),
  strictFetchCacheMode: Type.Boolean(),
  strictResponseType: Type.Boolean(),
}, closed);

export const EdgeRuntimeHostCompatDescriptorSchema = Type.Object({
  schema: Type.Literal(EDGE_RUNTIME_COMPAT_SCHEMA),
  min_supported_epoch: EdgeRuntimeCompatEpochSchema,
  max_supported_epoch: EdgeRuntimeCompatEpochSchema,
  current_epoch: EdgeRuntimeCompatEpochSchema,
  deprecated_below_epoch: Type.Union([EdgeRuntimeCompatEpochSchema, Type.Null()]),
  supported_flags: Type.Array(EdgeRuntimeCompatFlagSchema, {
    minItems: EDGE_RUNTIME_COMPAT_FLAGS.length,
    maxItems: EDGE_RUNTIME_COMPAT_FLAGS.length,
    uniqueItems: true,
  }),
}, closed);

interface CompatFlagSwitchRule {
  readonly key: keyof ResolvedEdgeRuntimeCompatFlags;
  readonly defaultEnabledEpoch: number;
  readonly enableFlag: EdgeRuntimeCompatFlag;
  readonly disableFlag: EdgeRuntimeCompatFlag;
}

const COMPAT_FLAG_SWITCH_RULES: readonly CompatFlagSwitchRule[] = [
  {
    key: "strictFetchRedirectError",
    defaultEnabledEpoch: 2,
    enableFlag: "strict_fetch_redirect_error",
    disableFlag: "legacy_follow_redirect_error",
  },
  {
    key: "strictFetchCacheMode",
    defaultEnabledEpoch: 2,
    enableFlag: "strict_fetch_cache_mode",
    disableFlag: "allow_shared_fetch_cache",
  },
  {
    key: "strictResponseType",
    defaultEnabledEpoch: 2,
    enableFlag: "strict_response_type",
    disableFlag: "legacy_json_response_coercion",
  },
];

const KNOWN_COMPAT_FLAGS: ReadonlySet<string> = new Set<string>(EDGE_RUNTIME_COMPAT_FLAGS);

export function isEdgeRuntimeCompatFlag(candidate: unknown): candidate is EdgeRuntimeCompatFlag {
  return typeof candidate === "string" && KNOWN_COMPAT_FLAGS.has(candidate);
}

function assertValidCompatEpochInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < 1
    || value > MAX_EDGE_RUNTIME_COMPAT_EPOCH
  ) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      `${label} must be an integer between 1 and ${MAX_EDGE_RUNTIME_COMPAT_EPOCH}`,
    );
  }
  return value;
}

export function normalizeEdgeRuntimeCompatFlags(
  flags: readonly unknown[] | undefined,
): EdgeRuntimeCompatFlag[] {
  if (flags === undefined) return [];
  if (!Array.isArray(flags) || flags.length > 32) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      "compat_flags must be an array of at most 32 supported Edge Runtime compatibility flags",
    );
  }
  const seen = new Set<EdgeRuntimeCompatFlag>();
  for (const item of flags) {
    if (!isEdgeRuntimeCompatFlag(item)) {
      throw new EdgeRuntimeCompatError(
        "COMPAT_CONFIG_INVALID",
        "compat_flags contains an unsupported Edge Runtime compatibility flag",
      );
    }
    if (seen.has(item)) {
      throw new EdgeRuntimeCompatError(
        "COMPAT_CONFIG_INVALID",
        `compat_flags contains a duplicate compatibility flag: ${item}`,
      );
    }
    seen.add(item);
  }
  for (const rule of COMPAT_FLAG_SWITCH_RULES) {
    if (seen.has(rule.enableFlag) && seen.has(rule.disableFlag)) {
      throw new EdgeRuntimeCompatError(
        "COMPAT_FLAGS_CONFLICT",
        `compat_flags cannot combine mutually exclusive flags '${rule.enableFlag}' and '${rule.disableFlag}'`,
      );
    }
  }
  return [...seen].sort();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidCompatEpochValue(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 1
    && value <= MAX_EDGE_RUNTIME_COMPAT_EPOCH;
}

function isValidUniqueCompatFlagArray(
  value: unknown,
  minItems: number,
  maxItems: number,
): value is EdgeRuntimeCompatFlag[] {
  if (!Array.isArray(value) || value.length < minItems || value.length > maxItems) {
    return false;
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (!isEdgeRuntimeCompatFlag(item) || seen.has(item)) {
      return false;
    }
    seen.add(item);
  }
  return true;
}

function checkEdgeRuntimeCompatConfig(value: unknown): value is EdgeRuntimeCompatConfig {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== "compat_epoch" && key !== "compat_flags") return false;
  }
  if (!isValidCompatEpochValue(value["compat_epoch"])) return false;
  if (
    value["compat_flags"] !== undefined
    && !isValidUniqueCompatFlagArray(value["compat_flags"], 0, 32)
  ) {
    return false;
  }
  return true;
}

function checkDeliveryFunctionRuntimeCompat(
  value: unknown,
): value is DeliveryFunctionRuntimeCompat {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== "compatEpoch" && key !== "compatFlags") return false;
  }
  if (!isValidCompatEpochValue(value["compatEpoch"])) return false;
  if (
    value["compatFlags"] !== undefined
    && !isValidUniqueCompatFlagArray(value["compatFlags"], 0, 32)
  ) {
    return false;
  }
  return true;
}

function checkEdgeRuntimeHostCompatDescriptor(
  value: unknown,
): value is EdgeRuntimeHostCompatDescriptor {
  if (!isPlainObject(value)) return false;
  const allowedKeys = new Set([
    "schema",
    "min_supported_epoch",
    "max_supported_epoch",
    "current_epoch",
    "deprecated_below_epoch",
    "supported_flags",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) return false;
  }
  return value["schema"] === EDGE_RUNTIME_COMPAT_SCHEMA
    && isValidCompatEpochValue(value["min_supported_epoch"])
    && isValidCompatEpochValue(value["max_supported_epoch"])
    && isValidCompatEpochValue(value["current_epoch"])
    && (value["deprecated_below_epoch"] === null
      || isValidCompatEpochValue(value["deprecated_below_epoch"]))
    && isValidUniqueCompatFlagArray(
      value["supported_flags"],
      EDGE_RUNTIME_COMPAT_FLAGS.length,
      EDGE_RUNTIME_COMPAT_FLAGS.length,
    );
}

export function parseEdgeRuntimeCompatConfig(value: unknown): EdgeRuntimeCompatConfig {
  if (!checkEdgeRuntimeCompatConfig(value)) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      "Invalid Edge Runtime compatibility configuration",
    );
  }
  const compatEpoch = assertValidCompatEpochInteger(value.compat_epoch, "compat_epoch");
  const normalizedFlags = normalizeEdgeRuntimeCompatFlags(value.compat_flags);
  return normalizedFlags.length > 0
    ? { compat_epoch: compatEpoch, compat_flags: normalizedFlags }
    : { compat_epoch: compatEpoch };
}

export function parseDeliveryFunctionRuntimeCompat(
  value: unknown,
): DeliveryFunctionRuntimeCompat {
  if (!checkDeliveryFunctionRuntimeCompat(value)) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      "Invalid delivery Function runtimeCompat configuration",
    );
  }
  const compatEpoch = assertValidCompatEpochInteger(value.compatEpoch, "runtimeCompat.compatEpoch");
  const normalizedFlags = normalizeEdgeRuntimeCompatFlags(value.compatFlags);
  return normalizedFlags.length > 0
    ? { compatEpoch, compatFlags: normalizedFlags }
    : { compatEpoch };
}

export function toEdgeRuntimeCompatConfig(
  compat: DeliveryFunctionRuntimeCompat,
): EdgeRuntimeCompatConfig {
  const parsed = parseDeliveryFunctionRuntimeCompat(compat);
  return parsed.compatFlags && parsed.compatFlags.length > 0
    ? { compat_epoch: parsed.compatEpoch, compat_flags: [...parsed.compatFlags] }
    : { compat_epoch: parsed.compatEpoch };
}

export function fromEdgeRuntimeCompatConfig(
  compat: EdgeRuntimeCompatConfig,
): DeliveryFunctionRuntimeCompat {
  const parsed = parseEdgeRuntimeCompatConfig(compat);
  return parsed.compat_flags && parsed.compat_flags.length > 0
    ? { compatEpoch: parsed.compat_epoch, compatFlags: [...parsed.compat_flags] }
    : { compatEpoch: parsed.compat_epoch };
}

/**
 * Derives the default [N - (windowEpochs - 1), N] sliding compatibility window for a given
 * current epoch N. Any epoch below minSupportedEpoch is retired automatically unless an
 * operator explicitly widens EDGE_RUNTIME_MIN_COMPAT_EPOCH.
 */
export function deriveEdgeRuntimeCompatSlidingWindow(
  currentEpoch: number = CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
  windowEpochs: number = EDGE_RUNTIME_COMPAT_SLIDING_WINDOW_EPOCHS,
): EdgeRuntimeCompatWindow {
  const validCurrent = assertValidCompatEpochInteger(currentEpoch, "currentEpoch");
  const validSpan = assertValidCompatEpochInteger(windowEpochs, "windowEpochs");
  const minSupportedEpoch = Math.max(MIN_EDGE_RUNTIME_COMPAT_EPOCH, validCurrent - (validSpan - 1));
  return {
    minSupportedEpoch,
    maxSupportedEpoch: validCurrent,
    currentEpoch: validCurrent,
    deprecatedBelowEpoch: validCurrent,
  };
}

export function resolveEdgeRuntimeCompatWindow(
  overrides?: Partial<EdgeRuntimeCompatWindow>,
): EdgeRuntimeCompatWindow {
  const minSupportedEpoch = assertValidCompatEpochInteger(
    overrides?.minSupportedEpoch ?? DEFAULT_HOST_MIN_SUPPORTED_COMPAT_EPOCH,
    "minSupportedEpoch",
  );
  const maxSupportedEpoch = assertValidCompatEpochInteger(
    overrides?.maxSupportedEpoch ?? DEFAULT_HOST_MAX_SUPPORTED_COMPAT_EPOCH,
    "maxSupportedEpoch",
  );
  const currentEpoch = assertValidCompatEpochInteger(
    overrides?.currentEpoch ?? Math.min(CURRENT_EDGE_RUNTIME_COMPAT_EPOCH, maxSupportedEpoch),
    "currentEpoch",
  );
  const rawDeprecatedBelow = overrides?.deprecatedBelowEpoch === undefined
    ? DEFAULT_HOST_DEPRECATED_BELOW_COMPAT_EPOCH
    : overrides.deprecatedBelowEpoch;
  const deprecatedBelowEpoch = rawDeprecatedBelow === null
    ? null
    : assertValidCompatEpochInteger(rawDeprecatedBelow, "deprecatedBelowEpoch");

  if (minSupportedEpoch < MIN_EDGE_RUNTIME_COMPAT_EPOCH) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      `minSupportedEpoch (${minSupportedEpoch}) cannot be below retired epoch floor (${MIN_EDGE_RUNTIME_COMPAT_EPOCH})`,
    );
  }
  if (maxSupportedEpoch > CURRENT_EDGE_RUNTIME_COMPAT_EPOCH) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      `maxSupportedEpoch (${maxSupportedEpoch}) cannot exceed this Edge Runtime implementation's current epoch (${CURRENT_EDGE_RUNTIME_COMPAT_EPOCH})`,
    );
  }
  if (minSupportedEpoch > maxSupportedEpoch) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      `minSupportedEpoch (${minSupportedEpoch}) cannot exceed maxSupportedEpoch (${maxSupportedEpoch})`,
    );
  }
  if (currentEpoch < minSupportedEpoch || currentEpoch > maxSupportedEpoch) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      `currentEpoch (${currentEpoch}) must lie within [${minSupportedEpoch}, ${maxSupportedEpoch}]`,
    );
  }
  if (
    deprecatedBelowEpoch !== null
    && (deprecatedBelowEpoch < minSupportedEpoch || deprecatedBelowEpoch > maxSupportedEpoch + 1)
  ) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      `deprecatedBelowEpoch (${deprecatedBelowEpoch}) must lie within [${minSupportedEpoch}, ${maxSupportedEpoch + 1}]`,
    );
  }
  return {
    minSupportedEpoch,
    maxSupportedEpoch,
    currentEpoch,
    deprecatedBelowEpoch,
  };
}

function parseOptionalEpochEnv(
  rawValue: string | undefined,
  envKey: string,
): number | undefined {
  if (rawValue === undefined || rawValue.trim() === "") return undefined;
  const trimmed = rawValue.trim();
  if (!/^[1-9]\d{0,6}$/.test(trimmed)) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      `${envKey} must be a positive integer compatibility epoch`,
    );
  }
  return assertValidCompatEpochInteger(Number(trimmed), envKey);
}

export function edgeRuntimeCompatWindowFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): EdgeRuntimeCompatWindow {
  const minSupportedEpoch = parseOptionalEpochEnv(
    env["EDGE_RUNTIME_MIN_COMPAT_EPOCH"],
    "EDGE_RUNTIME_MIN_COMPAT_EPOCH",
  );
  const maxSupportedEpoch = parseOptionalEpochEnv(
    env["EDGE_RUNTIME_MAX_COMPAT_EPOCH"],
    "EDGE_RUNTIME_MAX_COMPAT_EPOCH",
  );
  const rawDeprecated = env["EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH"];
  const deprecatedBelowEpoch = rawDeprecated?.trim().toLowerCase() === "none"
    ? null
    : parseOptionalEpochEnv(
        rawDeprecated,
        "EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH",
      );
  const resolvedMax = maxSupportedEpoch ?? DEFAULT_HOST_MAX_SUPPORTED_COMPAT_EPOCH;
  const resolvedMin = minSupportedEpoch ?? DEFAULT_HOST_MIN_SUPPORTED_COMPAT_EPOCH;
  const defaultDeprecated = deprecatedBelowEpoch !== undefined
    ? deprecatedBelowEpoch
    : Math.min(Math.max(DEFAULT_HOST_DEPRECATED_BELOW_COMPAT_EPOCH, resolvedMin), resolvedMax);
  return resolveEdgeRuntimeCompatWindow({
    minSupportedEpoch: resolvedMin,
    maxSupportedEpoch: resolvedMax,
    currentEpoch: Math.min(Math.max(CURRENT_EDGE_RUNTIME_COMPAT_EPOCH, resolvedMin), resolvedMax),
    deprecatedBelowEpoch: defaultDeprecated,
  });
}

export function resolveEdgeRuntimeCompatFlagsForEpoch(
  compatEpoch: number,
  compatFlags?: readonly EdgeRuntimeCompatFlag[],
): ResolvedEdgeRuntimeCompatFlags {
  const epoch = assertValidCompatEpochInteger(compatEpoch, "compat_epoch");
  const normalized = new Set<EdgeRuntimeCompatFlag>(
    normalizeEdgeRuntimeCompatFlags(compatFlags),
  );
  let strictFetchRedirectError = epoch >= 2;
  let strictFetchCacheMode = epoch >= 2;
  let strictResponseType = epoch >= 2;

  if (normalized.has("strict_fetch_redirect_error")) strictFetchRedirectError = true;
  if (normalized.has("legacy_follow_redirect_error")) strictFetchRedirectError = false;

  if (normalized.has("strict_fetch_cache_mode")) strictFetchCacheMode = true;
  if (normalized.has("allow_shared_fetch_cache")) strictFetchCacheMode = false;

  if (normalized.has("strict_response_type")) strictResponseType = true;
  if (normalized.has("legacy_json_response_coercion")) strictResponseType = false;

  return {
    strictFetchRedirectError,
    strictFetchCacheMode,
    strictResponseType,
  };
}

export function edgeRuntimeCompatFingerprint(
  compatEpoch: number,
  resolvedFlags: ResolvedEdgeRuntimeCompatFlags,
): string {
  return [
    `e${compatEpoch}`,
    `c${resolvedFlags.strictFetchCacheMode ? 1 : 0}`,
    `r${resolvedFlags.strictFetchRedirectError ? 1 : 0}`,
    `t${resolvedFlags.strictResponseType ? 1 : 0}`,
  ].join("-");
}

export function resolveEdgeRuntimeCompat(
  config?: {
    readonly compat_epoch?: unknown;
    readonly compat_flags?: readonly unknown[];
  } | null,
  window: EdgeRuntimeCompatWindow = resolveEdgeRuntimeCompatWindow(),
): ResolvedEdgeRuntimeCompat {
  if (config !== undefined && config !== null && (typeof config !== "object" || Array.isArray(config))) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      "Edge Runtime compatibility configuration must be an object",
    );
  }
  const explicitEpoch = config?.compat_epoch !== undefined;
  const compatEpoch = explicitEpoch
    ? assertValidCompatEpochInteger(config?.compat_epoch, "compat_epoch")
    : CURRENT_EDGE_RUNTIME_COMPAT_EPOCH;
  const compatFlags = normalizeEdgeRuntimeCompatFlags(config?.compat_flags);

  if (compatEpoch > window.maxSupportedEpoch) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_EPOCH_TOO_NEW",
      `Function requires compat_epoch ${compatEpoch}, which exceeds this Edge Runtime host maximum (${window.maxSupportedEpoch}); upgrade supacloud-edge-runtime before activation`,
      compatEpoch,
    );
  }
  if (compatEpoch < window.minSupportedEpoch) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_EPOCH_RETIRED",
      `Function compat_epoch ${compatEpoch} is below this Edge Runtime host minimum (${window.minSupportedEpoch}) and has been retired; recompile and redeploy with compat_epoch >= ${window.currentEpoch}`,
      compatEpoch,
    );
  }

  const resolvedFlags = resolveEdgeRuntimeCompatFlagsForEpoch(compatEpoch, compatFlags);
  const isDeprecated = window.deprecatedBelowEpoch !== null
    && compatEpoch < window.deprecatedBelowEpoch;
  const deprecationStatus: EdgeRuntimeCompatDeprecationStatus = isDeprecated
    ? "deprecated"
    : "current";
  const deprecationWarning = isDeprecated
    ? `Function runs on deprecated compat_epoch ${compatEpoch} (current host baseline is compat_epoch ${window.currentEpoch}); schedule redeployment before compat_epoch ${compatEpoch} leaves the supported window [${window.minSupportedEpoch}, ${window.maxSupportedEpoch}]`
    : null;

  return {
    compatEpoch,
    compatFlags,
    explicitEpoch,
    resolvedFlags,
    deprecationStatus,
    deprecationWarning,
    fingerprint: edgeRuntimeCompatFingerprint(compatEpoch, resolvedFlags),
  };
}

export function evaluateEdgeRuntimeCompatAdmission(
  config?: {
    readonly compat_epoch?: unknown;
    readonly compat_flags?: readonly unknown[];
  } | null,
  window: EdgeRuntimeCompatWindow = resolveEdgeRuntimeCompatWindow(),
): EdgeRuntimeCompatAdmission {
  try {
    return {
      status: "compatible",
      resolved: resolveEdgeRuntimeCompat(config, window),
    };
  } catch (error: unknown) {
    if (error instanceof EdgeRuntimeCompatError) {
      return {
        status: "blocked-safely",
        code: error.code,
        message: error.message,
        requestedEpoch: error.requestedEpoch,
        minSupportedEpoch: window.minSupportedEpoch,
        maxSupportedEpoch: window.maxSupportedEpoch,
      };
    }
    throw error;
  }
}

export function buildEdgeRuntimeHostCompatDescriptor(
  window: EdgeRuntimeCompatWindow = resolveEdgeRuntimeCompatWindow(),
): EdgeRuntimeHostCompatDescriptor {
  return {
    schema: EDGE_RUNTIME_COMPAT_SCHEMA,
    min_supported_epoch: window.minSupportedEpoch,
    max_supported_epoch: window.maxSupportedEpoch,
    current_epoch: window.currentEpoch,
    deprecated_below_epoch: window.deprecatedBelowEpoch,
    supported_flags: [...EDGE_RUNTIME_COMPAT_FLAGS],
  };
}

export function parseEdgeRuntimeHostCompatDescriptor(
  value: unknown,
): EdgeRuntimeHostCompatDescriptor {
  if (!checkEdgeRuntimeHostCompatDescriptor(value)) {
    throw new EdgeRuntimeCompatError(
      "COMPAT_CONFIG_INVALID",
      "Invalid Edge Runtime host compatibility descriptor",
    );
  }
  resolveEdgeRuntimeCompatWindow({
    minSupportedEpoch: value.min_supported_epoch,
    maxSupportedEpoch: value.max_supported_epoch,
    currentEpoch: value.current_epoch,
    deprecatedBelowEpoch: value.deprecated_below_epoch,
  });
  const seenFlags = new Set<EdgeRuntimeCompatFlag>();
  for (const flag of value.supported_flags) {
    if (!isEdgeRuntimeCompatFlag(flag)) {
      throw new EdgeRuntimeCompatError(
        "COMPAT_FLAG_UNKNOWN",
        `Unknown Edge Runtime compatibility flag '${String(flag)}'`,
      );
    }
    if (seenFlags.has(flag)) {
      throw new EdgeRuntimeCompatError(
        "COMPAT_FLAGS_DUPLICATE",
        `Duplicate Edge Runtime compatibility flag '${flag}'`,
      );
    }
    seenFlags.add(flag);
  }
  return {
    schema: EDGE_RUNTIME_COMPAT_SCHEMA,
    min_supported_epoch: value.min_supported_epoch,
    max_supported_epoch: value.max_supported_epoch,
    current_epoch: value.current_epoch,
    deprecated_below_epoch: value.deprecated_below_epoch,
    supported_flags: [...seenFlags].sort(),
  };
}
