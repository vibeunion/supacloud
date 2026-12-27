import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const PLATFORM_CUTOVER_PLAN_SCHEMA = "supacloud.platform-cutover-plan.v1" as const;
export const PLATFORM_CUTOVER_RECEIPT_SCHEMA = "supacloud.platform-cutover-receipt.v1" as const;
export const PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA =
  "supacloud.platform-legacy-key-retirement-receipt.v1" as const;

export const DEPRECATED_CONTRACT_SIGNALS = [
  "legacy_header_x_project_ref_only",
  "loopback_x_project_ref_only",
  "legacy_jwt_api_key",
  "legacy_mgmt_database_sql",
  "legacy_mgmt_unscoped_storage",
] as const;

export type DeprecatedContractSignal = (typeof DEPRECATED_CONTRACT_SIGNALS)[number];

export const DeprecatedContractSignalSchema = Type.Union([
  Type.Literal("legacy_header_x_project_ref_only"),
  Type.Literal("loopback_x_project_ref_only"),
  Type.Literal("legacy_jwt_api_key"),
  Type.Literal("legacy_mgmt_database_sql"),
  Type.Literal("legacy_mgmt_unscoped_storage"),
]);

export const DeprecatedSignalSummarySchema = Type.Object(
  {
    signal: DeprecatedContractSignalSchema,
    plane: Type.String({ minLength: 1 }),
    countInWindow: Type.Integer({ minimum: 0 }),
    lastSeenAt: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  },
  { additionalProperties: false },
);

export type DeprecatedSignalSummary = Static<typeof DeprecatedSignalSummarySchema>;

export const CatalogDeprecatedGucOffenderSchema = Type.Object(
  {
    objectKind: Type.String({ minLength: 1 }),
    schemaName: Type.String({ minLength: 1 }),
    objectName: Type.String({ minLength: 1 }),
    claimField: Type.String({ minLength: 1 }),
    ruleCode: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type CatalogDeprecatedGucOffender = Static<typeof CatalogDeprecatedGucOffenderSchema>;

export const TenantCutoverBlockerSchema = Type.Object(
  {
    code: Type.String({ minLength: 1 }),
    hard: Type.Boolean(),
    message: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type TenantCutoverBlocker = Static<typeof TenantCutoverBlockerSchema>;

export const TenantCutoverReadinessSchema = Type.Object(
  {
    projectRef: Type.String({ pattern: "^[A-Za-z0-9_-]{1,20}$" }),
    status: Type.String({ minLength: 1 }),
    ready: Type.Boolean(),
    autoReactivatableFunctions: Type.Array(Type.String({ minLength: 1 })),
    hardBlockedFunctions: Type.Array(Type.String({ minLength: 1 })),
    legacyApiKeysEnabled: Type.Boolean(),
    legacyApiKeysReadyToRetire: Type.Boolean(),
    deprecatedSignals: Type.Array(DeprecatedSignalSummarySchema),
    catalogGucOffenders: Type.Array(CatalogDeprecatedGucOffenderSchema),
    blockers: Type.Array(TenantCutoverBlockerSchema),
  },
  { additionalProperties: false },
);

export type TenantCutoverReadiness = Static<typeof TenantCutoverReadinessSchema>;

export const PlatformCutoverPlanSchema = Type.Object(
  {
    schema: Type.Literal(PLATFORM_CUTOVER_PLAN_SCHEMA),
    generatedAt: Type.String({ minLength: 1 }),
    targetVersion: Type.String({ minLength: 1 }),
    windowHours: Type.Integer({ minimum: 1, maximum: 8760 }),
    minSupportedCompatEpoch: Type.Integer({ minimum: 1 }),
    targetCompatEpoch: Type.Integer({ minimum: 1 }),
    ready: Type.Boolean(),
    totalProjects: Type.Integer({ minimum: 0 }),
    readyProjects: Type.Integer({ minimum: 0 }),
    blockedProjects: Type.Integer({ minimum: 0 }),
    tenants: Type.Array(TenantCutoverReadinessSchema),
    planSha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  },
  { additionalProperties: false },
);

export type PlatformCutoverPlan = Static<typeof PlatformCutoverPlanSchema>;

export const PlatformCutoverApplyRequestSchema = Type.Object(
  {
    targetVersion: Type.String({ minLength: 1 }),
    expectedPlanSha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    windowHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 8760 })),
    autoReactivateCompat: Type.Optional(Type.Boolean()),
    retireLegacyKeys: Type.Optional(Type.Boolean()),
    force: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export type PlatformCutoverApplyRequest = Static<typeof PlatformCutoverApplyRequestSchema>;

export const PlatformCutoverReceiptSchema = Type.Object(
  {
    schema: Type.Literal(PLATFORM_CUTOVER_RECEIPT_SCHEMA),
    cutoverId: Type.String({ minLength: 1 }),
    executedAt: Type.String({ minLength: 1 }),
    targetVersion: Type.String({ minLength: 1 }),
    verifiedPlanSha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    forced: Type.Boolean(),
    reactivatedFunctions: Type.Record(Type.String(), Type.Array(Type.String())),
    retiredLegacyKeyProjects: Type.Array(Type.String({ pattern: "^[A-Za-z0-9_-]{1,20}$" })),
    evaluatedProjects: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export type PlatformCutoverReceipt = Static<typeof PlatformCutoverReceiptSchema>;

export const PlatformRetireLegacyKeysProjectOutcomeSchema = Type.Object(
  {
    projectRef: Type.String({ pattern: "^[A-Za-z0-9_-]{1,20}$" }),
    previousLegacyApiKeysEnabled: Type.Boolean(),
    legacyApiKeysEnabled: Type.Boolean(),
    retired: Type.Boolean(),
    observedLegacyJwtUses: Type.Integer({ minimum: 0 }),
    blockers: Type.Array(TenantCutoverBlockerSchema),
  },
  { additionalProperties: false },
);

export type PlatformRetireLegacyKeysProjectOutcome = Static<
  typeof PlatformRetireLegacyKeysProjectOutcomeSchema
>;

export const PlatformRetireLegacyKeysReceiptSchema = Type.Object(
  {
    schema: Type.Literal(PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA),
    executedAt: Type.String({ minLength: 1 }),
    windowHours: Type.Integer({ minimum: 1, maximum: 8760 }),
    dryRun: Type.Boolean(),
    ready: Type.Boolean(),
    retiredCount: Type.Integer({ minimum: 0 }),
    blockedCount: Type.Integer({ minimum: 0 }),
    projects: Type.Array(PlatformRetireLegacyKeysProjectOutcomeSchema),
  },
  { additionalProperties: false },
);

export type PlatformRetireLegacyKeysReceipt = Static<typeof PlatformRetireLegacyKeysReceiptSchema>;

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(entries.map(([key, item]) => [key, canonicalizeJson(item)]));
}

/**
 * Mirrors `crates/contracts/src/cutover_plan.rs::PlatformCutoverPlan::compute_plan_sha256`
 * byte-for-byte, excluding volatile `generatedAt` and `planSha256`.
 */
export function computePlatformCutoverPlanSha256(
  plan: Omit<PlatformCutoverPlan, "generatedAt" | "planSha256"> & {
    generatedAt?: string;
    planSha256?: string;
  },
): string {
  const canonicalPayload = {
    schema: PLATFORM_CUTOVER_PLAN_SCHEMA,
    targetVersion: plan.targetVersion,
    windowHours: plan.windowHours,
    minSupportedCompatEpoch: plan.minSupportedCompatEpoch,
    targetCompatEpoch: plan.targetCompatEpoch,
    ready: plan.ready,
    totalProjects: plan.totalProjects,
    readyProjects: plan.readyProjects,
    blockedProjects: plan.blockedProjects,
    tenants: plan.tenants,
  };
  return createHash("sha256")
    .update(JSON.stringify(canonicalizeJson(canonicalPayload)), "utf8")
    .digest("hex");
}

export function parsePlatformCutoverPlan(value: unknown): PlatformCutoverPlan {
  if (!Value.Check(PlatformCutoverPlanSchema, value)) {
    const firstError = [...Value.Errors(PlatformCutoverPlanSchema, value)][0];
    throw new Error(
      `Invalid PlatformCutoverPlan${firstError ? ` at ${firstError.instancePath || "/"}: ${firstError.message}` : ""}`,
    );
  }
  const expectedSha = computePlatformCutoverPlanSha256(value);
  if (value.planSha256 !== expectedSha) {
    throw new Error(
      `PlatformCutoverPlan planSha256 mismatch: expected '${expectedSha}', got '${value.planSha256}'`,
    );
  }
  return value;
}

export function parsePlatformCutoverApplyRequest(value: unknown): PlatformCutoverApplyRequest {
  if (!Value.Check(PlatformCutoverApplyRequestSchema, value)) {
    const firstError = [...Value.Errors(PlatformCutoverApplyRequestSchema, value)][0];
    throw new Error(
      `Invalid PlatformCutoverApplyRequest${firstError ? ` at ${firstError.instancePath || "/"}: ${firstError.message}` : ""}`,
    );
  }
  return value;
}

export function parsePlatformCutoverReceipt(value: unknown): PlatformCutoverReceipt {
  if (!Value.Check(PlatformCutoverReceiptSchema, value)) {
    const firstError = [...Value.Errors(PlatformCutoverReceiptSchema, value)][0];
    throw new Error(
      `Invalid PlatformCutoverReceipt${firstError ? ` at ${firstError.instancePath || "/"}: ${firstError.message}` : ""}`,
    );
  }
  return value;
}

export function parsePlatformRetireLegacyKeysReceipt(
  value: unknown,
): PlatformRetireLegacyKeysReceipt {
  if (!Value.Check(PlatformRetireLegacyKeysReceiptSchema, value)) {
    const firstError = [...Value.Errors(PlatformRetireLegacyKeysReceiptSchema, value)][0];
    throw new Error(
      `Invalid PlatformRetireLegacyKeysReceipt${firstError ? ` at ${firstError.instancePath || "/"}: ${firstError.message}` : ""}`,
    );
  }
  return value;
}
