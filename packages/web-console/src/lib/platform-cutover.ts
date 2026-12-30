import { requestValidatedJson } from "./validated-json";

export type RequestFn = (url: string, options: RequestInit) => Promise<Response>;

export type DeprecatedContractSignalKind =
  | "legacy_header_x_project_ref_only"
  | "loopback_x_project_ref_only"
  | "legacy_jwt_api_key"
  | "legacy_mgmt_database_sql"
  | "legacy_mgmt_unscoped_storage";

export interface DeprecatedSignalObservation {
  signal: DeprecatedContractSignalKind | string;
  plane: string;
  countInWindow: number;
  lastSeenAt: string | null;
}

export interface CatalogGucOffender {
  objectKind: string;
  schemaName: string;
  objectName: string;
  claimField: string;
  ruleCode: string;
}

export interface CutoverBlocker {
  code: string;
  hard: boolean;
  message: string;
}

export interface TenantCutoverReadiness {
  projectRef: string;
  status: string;
  ready: boolean;
  autoReactivatableFunctions: string[];
  hardBlockedFunctions: string[];
  legacyApiKeysEnabled: boolean;
  legacyApiKeysReadyToRetire: boolean;
  deprecatedSignals: DeprecatedSignalObservation[];
  catalogGucOffenders: CatalogGucOffender[];
  blockers: CutoverBlocker[];
}

export interface PlatformCutoverPlan {
  schema: "supacloud.platform-cutover-plan.v1";
  generatedAt: string;
  targetVersion: string;
  windowHours: number;
  minSupportedCompatEpoch: number;
  targetCompatEpoch: number;
  ready: boolean;
  totalProjects: number;
  readyProjects: number;
  blockedProjects: number;
  planSha256: string;
  tenants: TenantCutoverReadiness[];
}

export interface PlatformCutoverReceipt {
  schema: "supacloud.platform-cutover-receipt.v1";
  cutoverId: string;
  executedAt: string;
  targetVersion: string;
  verifiedPlanSha256: string;
  forced: boolean;
  reactivatedFunctions: Record<string, string[]>;
  retiredLegacyKeyProjects: string[];
  evaluatedProjects: number;
}

export type PlatformCutoverOutcome =
  | { kind: "applied"; receipt: PlatformCutoverReceipt }
  | {
      kind: "conflict";
      code: string;
      message: string;
      currentPlan: PlatformCutoverPlan | null;
    };

export interface RetiredProjectKeyOutcome {
  projectRef: string;
  previousLegacyApiKeysEnabled: boolean;
  legacyApiKeysEnabled: boolean;
  retired: boolean;
  observedLegacyJwtUses: number;
  blockers: CutoverBlocker[];
}

export interface PlatformRetireLegacyKeysReceipt {
  schema: "supacloud.platform-legacy-key-retirement-receipt.v1";
  executedAt: string;
  windowHours: number;
  dryRun: boolean;
  ready: boolean;
  retiredCount: number;
  blockedCount: number;
  projects: RetiredProjectKeyOutcome[];
}

export type PlatformRetireLegacyKeysOutcome =
  | { kind: "completed"; receipt: PlatformRetireLegacyKeysReceipt }
  | {
      kind: "blocked";
      code: string;
      message: string;
      receipt: PlatformRetireLegacyKeysReceipt | null;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid string field: ${field}`);
  return value;
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Invalid boolean field: ${field}`);
  return value;
}

function asNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid integer field: ${field}`);
  }
  return value;
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`Invalid string array field: ${field}`);
  }
  return value;
}

export function parseCutoverBlocker(value: unknown): CutoverBlocker {
  if (!isRecord(value)) throw new Error("Invalid cutover blocker");
  return {
    code: asString(value.code, "blocker.code"),
    hard: asBoolean(value.hard, "blocker.hard"),
    message: asString(value.message, "blocker.message"),
  };
}

export function parsePlatformCutoverPlan(value: unknown): PlatformCutoverPlan {
  if (!isRecord(value) || value.schema !== "supacloud.platform-cutover-plan.v1") {
    throw new Error("Invalid platform cutover plan schema");
  }
  if (!Array.isArray(value.tenants)) throw new Error("Invalid tenants array");
  return {
    schema: "supacloud.platform-cutover-plan.v1",
    generatedAt: asString(value.generatedAt, "generatedAt"),
    targetVersion: asString(value.targetVersion, "targetVersion"),
    windowHours: asNonNegativeInt(value.windowHours, "windowHours"),
    minSupportedCompatEpoch: asNonNegativeInt(value.minSupportedCompatEpoch, "minSupportedCompatEpoch"),
    targetCompatEpoch: asNonNegativeInt(value.targetCompatEpoch, "targetCompatEpoch"),
    ready: asBoolean(value.ready, "ready"),
    totalProjects: asNonNegativeInt(value.totalProjects, "totalProjects"),
    readyProjects: asNonNegativeInt(value.readyProjects, "readyProjects"),
    blockedProjects: asNonNegativeInt(value.blockedProjects, "blockedProjects"),
    planSha256: asString(value.planSha256, "planSha256"),
    tenants: value.tenants.map((tenant) => {
      if (!isRecord(tenant)) throw new Error("Invalid tenant cutover entry");
      if (!Array.isArray(tenant.deprecatedSignals) || !Array.isArray(tenant.catalogGucOffenders) || !Array.isArray(tenant.blockers)) {
        throw new Error("Invalid tenant diagnostics lists");
      }
      return {
        projectRef: asString(tenant.projectRef, "tenant.projectRef"),
        status: asString(tenant.status, "tenant.status"),
        ready: asBoolean(tenant.ready, "tenant.ready"),
        autoReactivatableFunctions: asStringArray(tenant.autoReactivatableFunctions, "autoReactivatableFunctions"),
        hardBlockedFunctions: asStringArray(tenant.hardBlockedFunctions, "hardBlockedFunctions"),
        legacyApiKeysEnabled: asBoolean(tenant.legacyApiKeysEnabled, "legacyApiKeysEnabled"),
        legacyApiKeysReadyToRetire: asBoolean(tenant.legacyApiKeysReadyToRetire, "legacyApiKeysReadyToRetire"),
        deprecatedSignals: tenant.deprecatedSignals.map((sig) => {
          if (!isRecord(sig)) throw new Error("Invalid deprecated signal");
          return {
            signal: asString(sig.signal, "signal"),
            plane: asString(sig.plane, "plane"),
            countInWindow: asNonNegativeInt(sig.countInWindow, "countInWindow"),
            lastSeenAt: sig.lastSeenAt === null || sig.lastSeenAt === undefined ? null : asString(sig.lastSeenAt, "lastSeenAt"),
          };
        }),
        catalogGucOffenders: tenant.catalogGucOffenders.map((off) => {
          if (!isRecord(off)) throw new Error("Invalid catalog GUC offender");
          return {
            objectKind: asString(off.objectKind, "objectKind"),
            schemaName: asString(off.schemaName, "schemaName"),
            objectName: asString(off.objectName, "objectName"),
            claimField: asString(off.claimField, "claimField"),
            ruleCode: asString(off.ruleCode, "ruleCode"),
          };
        }),
        blockers: tenant.blockers.map(parseCutoverBlocker),
      };
    }),
  };
}

export function parsePlatformCutoverReceipt(value: unknown): PlatformCutoverReceipt {
  if (!isRecord(value) || value.schema !== "supacloud.platform-cutover-receipt.v1") {
    throw new Error("Invalid platform cutover receipt schema");
  }
  if (!isRecord(value.reactivatedFunctions)) {
    throw new Error("Invalid reactivatedFunctions map");
  }
  const reactivatedFunctions: Record<string, string[]> = {};
  for (const [project, slugs] of Object.entries(value.reactivatedFunctions)) {
    reactivatedFunctions[project] = asStringArray(slugs, `reactivatedFunctions.${project}`);
  }
  return {
    schema: "supacloud.platform-cutover-receipt.v1",
    cutoverId: asString(value.cutoverId, "cutoverId"),
    executedAt: asString(value.executedAt, "executedAt"),
    targetVersion: asString(value.targetVersion, "targetVersion"),
    verifiedPlanSha256: asString(value.verifiedPlanSha256, "verifiedPlanSha256"),
    forced: asBoolean(value.forced, "forced"),
    reactivatedFunctions,
    retiredLegacyKeyProjects: asStringArray(value.retiredLegacyKeyProjects, "retiredLegacyKeyProjects"),
    evaluatedProjects: asNonNegativeInt(value.evaluatedProjects, "evaluatedProjects"),
  };
}

export function parsePlatformRetireLegacyKeysReceipt(value: unknown): PlatformRetireLegacyKeysReceipt {
  if (!isRecord(value) || value.schema !== "supacloud.platform-legacy-key-retirement-receipt.v1") {
    throw new Error("Invalid platform legacy key retirement receipt");
  }
  if (!Array.isArray(value.projects)) throw new Error("Invalid retirement projects list");
  return {
    schema: "supacloud.platform-legacy-key-retirement-receipt.v1",
    executedAt: asString(value.executedAt, "executedAt"),
    windowHours: asNonNegativeInt(value.windowHours, "windowHours"),
    dryRun: asBoolean(value.dryRun, "dryRun"),
    ready: asBoolean(value.ready, "ready"),
    retiredCount: asNonNegativeInt(value.retiredCount, "retiredCount"),
    blockedCount: asNonNegativeInt(value.blockedCount, "blockedCount"),
    projects: value.projects.map((item) => {
      if (!isRecord(item) || !Array.isArray(item.blockers)) {
        throw new Error("Invalid retired project key entry");
      }
      return {
        projectRef: asString(item.projectRef, "project.projectRef"),
        previousLegacyApiKeysEnabled: asBoolean(item.previousLegacyApiKeysEnabled, "previousLegacyApiKeysEnabled"),
        legacyApiKeysEnabled: asBoolean(item.legacyApiKeysEnabled, "legacyApiKeysEnabled"),
        retired: asBoolean(item.retired, "retired"),
        observedLegacyJwtUses: asNonNegativeInt(item.observedLegacyJwtUses, "observedLegacyJwtUses"),
        blockers: item.blockers.map(parseCutoverBlocker),
      };
    }),
  };
}

export function clampCutoverWindowHours(value: number): number {
  if (!Number.isFinite(value)) return 24;
  return Math.min(8760, Math.max(1, Math.trunc(value)));
}

export async function loadPlatformCutoverPlan(
  params: { targetVersion?: string; windowHours?: number; projectRef?: string },
  request: RequestFn,
  signal?: AbortSignal,
): Promise<PlatformCutoverPlan> {
  const query = new URLSearchParams();
  if (params.targetVersion?.trim()) query.set("target_version", params.targetVersion.trim());
  if (params.windowHours !== undefined) {
    query.set("window_hours", String(clampCutoverWindowHours(params.windowHours)));
  }
  if (params.projectRef?.trim()) query.set("project_ref", params.projectRef.trim());
  const qs = query.toString();
  const url = `/v1/platform/cutover-plan${qs ? `?${qs}` : ""}`;
  return requestValidatedJson(
    url,
    request,
    (payload) => parsePlatformCutoverPlan(payload),
    signal ? { signal } : {},
    { statuses: [200] },
  );
}

export async function applyPlatformCutover(
  body: {
    targetVersion: string;
    expectedPlanSha256: string;
    windowHours: number;
    autoReactivateCompat: boolean;
    retireLegacyKeys: boolean;
    force: boolean;
  },
  request: RequestFn,
): Promise<PlatformCutoverOutcome> {
  const payloadBody = {
    targetVersion: body.targetVersion.trim() || "2.0.0",
    expectedPlanSha256: body.expectedPlanSha256.trim(),
    windowHours: clampCutoverWindowHours(body.windowHours),
    autoReactivateCompat: body.autoReactivateCompat,
    retireLegacyKeys: body.retireLegacyKeys,
    force: body.force,
  };
  return requestValidatedJson(
    "/v1/platform/cutover",
    request,
    (payload, status) => {
      if (status === 200) {
        return { kind: "applied", receipt: parsePlatformCutoverReceipt(payload) };
      }
      if (!isRecord(payload)) throw new Error("Invalid cutover conflict response");
      let currentPlan: PlatformCutoverPlan | null = null;
      if (payload.currentPlan !== undefined && payload.currentPlan !== null) {
        currentPlan = parsePlatformCutoverPlan(payload.currentPlan);
      }
      return {
        kind: "conflict",
        code: typeof payload.code === "string" ? payload.code : "PLATFORM_CUTOVER_BLOCKED",
        message:
          typeof payload.message === "string"
            ? payload.message
            : typeof payload.error === "string"
              ? payload.error
              : "Platform cutover blocked",
        currentPlan,
      };
    },
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payloadBody),
    },
    { statuses: [200, 409] },
  );
}

export async function retirePlatformLegacyApiKeys(
  body: {
    projectRef?: string;
    windowHours: number;
    dryRun: boolean;
    force: boolean;
  },
  request: RequestFn,
): Promise<PlatformRetireLegacyKeysOutcome> {
  const trimmedProject = body.projectRef?.trim();
  const payloadBody = {
    ...(trimmedProject ? { projectRef: trimmedProject } : {}),
    windowHours: clampCutoverWindowHours(body.windowHours),
    dryRun: body.dryRun,
    force: body.force,
  };
  return requestValidatedJson(
    "/v1/platform/api-keys/retire-legacy",
    request,
    (payload, status) => {
      if (status === 200) {
        return {
          kind: "completed",
          receipt: parsePlatformRetireLegacyKeysReceipt(payload),
        };
      }
      if (!isRecord(payload)) throw new Error("Invalid retire-legacy conflict response");
      const receipt =
        payload.receipt !== undefined && payload.receipt !== null
          ? parsePlatformRetireLegacyKeysReceipt(payload.receipt)
          : null;
      return {
        kind: "blocked",
        code: typeof payload.code === "string" ? payload.code : "LEGACY_API_KEY_RETIREMENT_BLOCKED",
        message:
          typeof payload.message === "string"
            ? payload.message
            : "Legacy API key retirement blocked",
        receipt,
      };
    },
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payloadBody),
    },
    { statuses: [200, 409] },
  );
}
