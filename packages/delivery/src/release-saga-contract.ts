import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  parseReleaseReceipt,
  parseReleaseScope,
  type ReleaseReceipt,
  type ReleaseScope,
} from "./release-contract";

export const PROJECT_RELEASE_APPLY_SCHEMA = "supacloud.project-release-apply.v1";
export const PROJECT_RELEASE_CHECKPOINT_SCHEMA = "supacloud.project-release-checkpoint.v1";
export const DATA_PLANE_SNAPSHOT_SCHEMA = "supacloud.data-plane-snapshot.v1";
export const RUST_CUTOVER_RECEIPT_SCHEMA = "supacloud.rust-cutover-receipt.v1";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPERATIONAL_PROJECT_REF = /^[A-Za-z0-9_-]{1,20}$/;
const ENVIRONMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FUNCTION_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const POSITIVE_INTEGER_VERSION = /^[1-9][0-9]*$/;

export type EnvironmentResourceKind = "bucket" | "queue" | "pgredis" | "secret_ref";

export interface DeclaredResourceBinding {
  logicalName: string;
  kind: EnvironmentResourceKind;
  targetName: string;
  publicRead: boolean;
}

export interface StagedFunctionBinding {
  slug: string;
  version: string;
  artifactSha256: string;
  expectedActivationId: string;
}

export interface StagedFrontendBinding {
  deploymentId: string;
  releaseId: string;
  treeSha256: string;
  expectedActiveReleaseId: string;
  expectedActivationId: string;
}

export type ScheduleHttpMethod = "GET" | "POST";
export type ScheduleOverlapPolicy = "skip" | "buffer_one" | "allow";

export interface DesiredScheduleSpec {
  name: string;
  slug: string;
  cron: string;
  method: ScheduleHttpMethod;
  overlapPolicy?: ScheduleOverlapPolicy | null;
  maxAttempts?: number | null;
  timeoutSeconds?: number | null;
}

export interface SmokeProbeSpec {
  slug: string;
  path: string;
  expectedStatus: number;
}

export interface ReleaseCanaryPolicy {
  observationWindowSeconds: number;
  max5xxRatioPermille: number;
  minSampleRequests: number;
  smokePaths: SmokeProbeSpec[];
  runAuthCanaryProbe: boolean;
}

export const DEFAULT_RELEASE_CANARY_POLICY: ReleaseCanaryPolicy = {
  observationWindowSeconds: 30,
  max5xxRatioPermille: 50,
  minSampleRequests: 10,
  smokePaths: [],
  runAuthCanaryProbe: false,
};

export interface StagedMigrationPayload {
  name: string;
  version: string;
  statements: string[];
}

export interface SubmitProjectReleaseInput {
  schema: typeof PROJECT_RELEASE_APPLY_SCHEMA;
  mutationId: string;
  scope: ReleaseScope;
  expectedFunctionReleaseId: string | null;
  resourceBindings: DeclaredResourceBinding[];
  stagedMigrations: StagedMigrationPayload[];
  stagedFunctions: StagedFunctionBinding[];
  stagedFrontend: StagedFrontendBinding | null;
  desiredSchedules: DesiredScheduleSpec[] | null;
  allowRemovedFunctions: boolean;
  allowDestructiveMigrations: boolean;
  canary: ReleaseCanaryPolicy;
}

export type ReleaseSagaStep =
  | "preflight_fenced"
  | "resources_reconciled"
  | "migrations_applied"
  | "postrust_schema_synced"
  | "candidates_preheated"
  | "functions_activated"
  | "frontend_activated"
  | "schedules_converged"
  | "canary_verifying"
  | "reconciled"
  | "rollback_schedules"
  | "rollback_frontend"
  | "rollback_functions"
  | "rolled_back";

export interface ChildMutationIds {
  functionActivationId: string;
  frontendActivationId: string;
  rollbackFunctionId: string;
  rollbackFrontendId: string;
}

export interface ActiveFunctionMemberPointer {
  slug: string;
  version: string;
  activationId: string;
  artifactSha256: string;
}

export interface ActiveFrontendPointer {
  deploymentId: string;
  releaseId: string | null;
  activationId: string | null;
  treeSha256: string | null;
  previousRouteKind: string;
}

export interface BeforeReadBackSnapshot {
  functionReleaseId: string | null;
  functionGeneration: number;
  functions: ActiveFunctionMemberPointer[];
  frontend: ActiveFrontendPointer | null;
  schedules: DesiredScheduleSpec[] | null;
  maxMigrationVersion: string | null;
}

export interface AfterReadBackSnapshot {
  functionReleaseId: string | null;
  functionGeneration: number;
  functions: ActiveFunctionMemberPointer[];
  frontend: ActiveFrontendPointer | null;
  schedules: DesiredScheduleSpec[] | null;
  appliedMigrations: string[];
  postrustReloadTier: string;
  reconciledResources: string[];
}

export interface ReleaseSagaCheckpoint {
  schema: typeof PROJECT_RELEASE_CHECKPOINT_SCHEMA;
  step: ReleaseSagaStep;
  scopeSha256: string;
  autoRollbackEligible: boolean;
  childIds: ChildMutationIds;
  beforeSnapshot: BeforeReadBackSnapshot;
  afterSnapshot: AfterReadBackSnapshot | null;
  canaryDeadlineIso: string | null;
  failureReasonCode: string | null;
  retainedExpandMigrations: string[];
  receiptDraft: ReleaseReceipt;
}

export interface DestructiveDdlFinding {
  statementIndex: number;
  ruleCode: string;
  summary: string;
}

export interface MigrationSafetyClassification {
  autoRollbackEligible: boolean;
  destructiveFindings: DestructiveDdlFinding[];
}

export type TenantServingStatus = "active" | "paused" | "maintenance_quiesced";
export type ApiPrincipalRole = "anon" | "authenticated" | "service_role";

export interface OpaqueKeyDigestEntry {
  keyId: string;
  digestSha256: string;
  role: ApiPrincipalRole;
  expiresAtMs?: number | null;
}

export interface JwksRsaOrEcPublicKey {
  kid: string;
  kty: string;
  alg: string;
  crv?: string | null;
  x?: string | null;
  y?: string | null;
  n?: string | null;
  e?: string | null;
}

export interface TenantDataPlaneProjection {
  projectRef: string;
  status: TenantServingStatus;
  postrustPort: number;
  rateLimitRps: number;
  storageMaxObjectBytes: number;
  opaqueKeys: OpaqueKeyDigestEntry[];
  jwksPublicKeys: JwksRsaOrEcPublicKey[];
  backgroundRoutes: Record<string, string[]>;
  activeFunctionReleaseId: string | null;
  activeFrontendReleaseId: string | null;
  aiGatewayConfig?: Record<string, unknown> | null;
  apiHosts?: string[];
}

export interface DataPlaneSnapshot {
  schema: typeof DATA_PLANE_SNAPSHOT_SCHEMA;
  generation: number;
  issuedAt: string;
  globalMaintenanceQuiesced: boolean;
  tenants: Record<string, TenantDataPlaneProjection>;
  signatureHmacSha256: string;
}

export interface RustCutoverReceipt {
  schema: typeof RUST_CUTOVER_RECEIPT_SCHEMA;
  cutoverId: string;
  executedAt: string;
  downtimeMode: boolean;
  quiescedBunMutations: number;
  migratedProjects: string[];
  snapshotGeneration: number;
  snapshotHmacSha256: string;
  verifiedServices: string[];
}

const VALID_RESOURCE_KINDS: readonly EnvironmentResourceKind[] = [
  "bucket",
  "queue",
  "pgredis",
  "secret_ref",
];

const VALID_OVERLAP_POLICIES: readonly ScheduleOverlapPolicy[] = [
  "skip",
  "buffer_one",
  "allow",
];

const VALID_SAGA_STEPS: readonly ReleaseSagaStep[] = [
  "preflight_fenced",
  "resources_reconciled",
  "migrations_applied",
  "postrust_schema_synced",
  "candidates_preheated",
  "functions_activated",
  "frontend_activated",
  "schedules_converged",
  "canary_verifying",
  "reconciled",
  "rollback_schedules",
  "rollback_frontend",
  "rollback_functions",
  "rolled_back",
];

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${label} contains unsupported field '${key}'`);
    }
  }
  for (const req of required) {
    if (!Object.hasOwn(value, req)) {
      throw new Error(`${label} is missing required field '${req}'`);
    }
  }
}

function nonEmptyString(value: unknown, label: string, pattern?: RegExp): string {
  if (typeof value !== "string" || value.length === 0 || (pattern && !pattern.test(value))) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function nullableString(value: unknown, label: string, pattern?: RegExp): string | null {
  if (value === null || value === undefined) return null;
  return nonEmptyString(value, label, pattern);
}

function integerInBounds(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseDeclaredResourceBinding(value: unknown, index: number): DeclaredResourceBinding {
  const rec = asRecord(value, `resourceBindings[${index}]`);
  assertAllowedKeys(
    rec,
    ["logicalName", "kind", "targetName", "publicRead"],
    ["logicalName", "kind", "targetName"],
    `resourceBindings[${index}]`,
  );
  const kind = rec["kind"];
  if (typeof kind !== "string" || !VALID_RESOURCE_KINDS.includes(kind as EnvironmentResourceKind)) {
    throw new Error(`resourceBindings[${index}].kind is invalid`);
  }
  const publicRead = rec["publicRead"] === undefined ? false : rec["publicRead"];
  if (typeof publicRead !== "boolean") {
    throw new Error(`resourceBindings[${index}].publicRead must be a boolean`);
  }
  return {
    logicalName: nonEmptyString(rec["logicalName"], `resourceBindings[${index}].logicalName`),
    kind: kind as EnvironmentResourceKind,
    targetName: nonEmptyString(rec["targetName"], `resourceBindings[${index}].targetName`),
    publicRead,
  };
}

function parseStagedMigrationPayload(value: unknown, index: number): StagedMigrationPayload {
  const rec = asRecord(value, `stagedMigrations[${index}]`);
  assertAllowedKeys(
    rec,
    ["name", "version", "statements"],
    ["name", "version", "statements"],
    `stagedMigrations[${index}]`,
  );
  if (!Array.isArray(rec["statements"])) {
    throw new Error(`stagedMigrations[${index}].statements must be an array`);
  }
  const statements = rec["statements"].map((stmt, sIdx) => {
    if (typeof stmt !== "string") {
      throw new Error(`stagedMigrations[${index}].statements[${sIdx}] must be a string`);
    }
    return stmt;
  });
  return {
    name: nonEmptyString(rec["name"], `stagedMigrations[${index}].name`),
    version: nonEmptyString(rec["version"], `stagedMigrations[${index}].version`),
    statements,
  };
}

function parseStagedFunctionBinding(value: unknown, index: number): StagedFunctionBinding {
  const rec = asRecord(value, `stagedFunctions[${index}]`);
  assertAllowedKeys(
    rec,
    ["slug", "version", "artifactSha256", "expectedActivationId"],
    ["slug", "version", "artifactSha256", "expectedActivationId"],
    `stagedFunctions[${index}]`,
  );
  const slug = nonEmptyString(rec["slug"], `stagedFunctions[${index}].slug`, FUNCTION_SLUG);
  const version = nonEmptyString(
    rec["version"],
    `Function '${slug}' staged version`,
    POSITIVE_INTEGER_VERSION,
  );
  const artifactSha256 = nonEmptyString(
    rec["artifactSha256"],
    `Function '${slug}' artifactSha256`,
    SHA256_HEX,
  );
  const expectedActivationId = nonEmptyString(
    rec["expectedActivationId"],
    `Function '${slug}' expectedActivationId`,
  );
  if (
    expectedActivationId !== "legacy"
    && expectedActivationId !== "absent"
    && !UUID_V4.test(expectedActivationId)
  ) {
    throw new Error(`Function '${slug}' expectedActivationId is invalid`);
  }
  return { slug, version, artifactSha256, expectedActivationId };
}

function parseStagedFrontendBinding(value: unknown): StagedFrontendBinding {
  const rec = asRecord(value, "stagedFrontend");
  assertAllowedKeys(
    rec,
    ["deploymentId", "releaseId", "treeSha256", "expectedActiveReleaseId", "expectedActivationId"],
    ["deploymentId", "releaseId", "treeSha256", "expectedActiveReleaseId", "expectedActivationId"],
    "stagedFrontend",
  );
  const deploymentId = nonEmptyString(rec["deploymentId"], "stagedFrontend.deploymentId", ENVIRONMENT_ID);
  const releaseId = nonEmptyString(rec["releaseId"], "stagedFrontend.releaseId");
  const treeSha256 = nonEmptyString(rec["treeSha256"], "stagedFrontend.treeSha256", SHA256_HEX);
  const expectedActiveReleaseId = nonEmptyString(
    rec["expectedActiveReleaseId"],
    "stagedFrontend.expectedActiveReleaseId",
  );
  if (expectedActiveReleaseId !== "absent" && !SHA256_HEX.test(expectedActiveReleaseId)) {
    throw new Error("stagedFrontend expectedActiveReleaseId is invalid");
  }
  const expectedActivationId = nonEmptyString(
    rec["expectedActivationId"],
    "stagedFrontend.expectedActivationId",
  );
  if (expectedActivationId !== "absent" && !UUID_V4.test(expectedActivationId)) {
    throw new Error("stagedFrontend expectedActivationId is invalid");
  }
  return {
    deploymentId,
    releaseId,
    treeSha256,
    expectedActiveReleaseId,
    expectedActivationId,
  };
}

function parseDesiredScheduleSpec(value: unknown, index: number): DesiredScheduleSpec {
  const rec = asRecord(value, `desiredSchedules[${index}]`);
  assertAllowedKeys(
    rec,
    ["name", "slug", "cron", "method", "overlapPolicy", "maxAttempts", "timeoutSeconds"],
    ["name", "slug", "cron", "method"],
    `desiredSchedules[${index}]`,
  );
  const method = rec["method"];
  if (method !== "GET" && method !== "POST") {
    throw new Error(`desiredSchedules[${index}].method must be GET or POST`);
  }
  const overlapRaw = rec["overlapPolicy"];
  let overlapPolicy: ScheduleOverlapPolicy | null | undefined;
  if (overlapRaw === null || overlapRaw === undefined) {
    overlapPolicy = overlapRaw;
  } else if (
    typeof overlapRaw === "string"
    && VALID_OVERLAP_POLICIES.includes(overlapRaw as ScheduleOverlapPolicy)
  ) {
    overlapPolicy = overlapRaw as ScheduleOverlapPolicy;
  } else {
    throw new Error(`desiredSchedules[${index}].overlapPolicy is invalid`);
  }
  const maxAttempts = rec["maxAttempts"] === null || rec["maxAttempts"] === undefined
    ? rec["maxAttempts"]
    : integerInBounds(rec["maxAttempts"], 1, 255, `desiredSchedules[${index}].maxAttempts`);
  const timeoutSeconds = rec["timeoutSeconds"] === null || rec["timeoutSeconds"] === undefined
    ? rec["timeoutSeconds"]
    : integerInBounds(rec["timeoutSeconds"], 1, 65535, `desiredSchedules[${index}].timeoutSeconds`);
  return {
    name: nonEmptyString(rec["name"], `desiredSchedules[${index}].name`),
    slug: nonEmptyString(rec["slug"], `desiredSchedules[${index}].slug`, FUNCTION_SLUG),
    cron: nonEmptyString(rec["cron"], `desiredSchedules[${index}].cron`),
    method,
    ...(overlapPolicy !== undefined ? { overlapPolicy } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
  };
}

function parseSmokeProbeSpec(value: unknown, index: number): SmokeProbeSpec {
  const rec = asRecord(value, `canary.smokePaths[${index}]`);
  assertAllowedKeys(
    rec,
    ["slug", "path", "expectedStatus"],
    ["slug", "path", "expectedStatus"],
    `canary.smokePaths[${index}]`,
  );
  const slug = nonEmptyString(rec["slug"], `canary.smokePaths[${index}].slug`, FUNCTION_SLUG);
  const path = nonEmptyString(rec["path"], `canary.smokePaths[${index}].path`);
  if (!path.startsWith("/")) {
    throw new Error("canary smokePaths entry must reference a valid function slug and '/' path");
  }
  return {
    slug,
    path,
    expectedStatus: integerInBounds(
      rec["expectedStatus"],
      100,
      599,
      `canary.smokePaths[${index}].expectedStatus`,
    ),
  };
}

function parseCanaryPolicy(value: unknown): ReleaseCanaryPolicy {
  if (value === undefined) {
    return { ...DEFAULT_RELEASE_CANARY_POLICY, smokePaths: [] };
  }
  const rec = asRecord(value, "canary");
  assertAllowedKeys(
    rec,
    [
      "observationWindowSeconds",
      "max5xxRatioPermille",
      "minSampleRequests",
      "smokePaths",
      "runAuthCanaryProbe",
    ],
    ["observationWindowSeconds", "max5xxRatioPermille", "minSampleRequests"],
    "canary",
  );
  const observationWindowSeconds = integerInBounds(
    rec["observationWindowSeconds"],
    0,
    300,
    "canary.observationWindowSeconds",
  );
  const max5xxRatioPermille = integerInBounds(
    rec["max5xxRatioPermille"],
    0,
    1000,
    "canary.max5xxRatioPermille",
  );
  const minSampleRequests = integerInBounds(
    rec["minSampleRequests"],
    0,
    4_294_967_295,
    "canary.minSampleRequests",
  );
  const smokePathsRaw = rec["smokePaths"] === undefined ? [] : rec["smokePaths"];
  if (!Array.isArray(smokePathsRaw)) {
    throw new Error("canary.smokePaths must be an array");
  }
  const runAuthCanaryProbe = rec["runAuthCanaryProbe"] === undefined ? false : rec["runAuthCanaryProbe"];
  if (typeof runAuthCanaryProbe !== "boolean") {
    throw new Error("canary.runAuthCanaryProbe must be a boolean");
  }
  return {
    observationWindowSeconds,
    max5xxRatioPermille,
    minSampleRequests,
    smokePaths: smokePathsRaw.map(parseSmokeProbeSpec),
    runAuthCanaryProbe,
  };
}

export function parseSubmitProjectReleaseInput(value: unknown): SubmitProjectReleaseInput {
  const rec = asRecord(value, "SubmitProjectReleaseInput");
  assertAllowedKeys(
    rec,
    [
      "schema",
      "mutationId",
      "scope",
      "expectedFunctionReleaseId",
      "resourceBindings",
      "stagedMigrations",
      "stagedFunctions",
      "stagedFrontend",
      "desiredSchedules",
      "allowRemovedFunctions",
      "allowDestructiveMigrations",
      "canary",
    ],
    ["schema", "mutationId", "scope"],
    "SubmitProjectReleaseInput",
  );
  if (rec["schema"] !== PROJECT_RELEASE_APPLY_SCHEMA) {
    throw new Error("Release apply schema is invalid");
  }
  const mutationId = nonEmptyString(rec["mutationId"], "mutationId", UUID_V4);
  const scope = parseReleaseScope(rec["scope"]);
  const expectedFunctionReleaseId = nullableString(
    rec["expectedFunctionReleaseId"],
    "expectedFunctionReleaseId",
    UUID_V4,
  );
  const resourceBindingsRaw = rec["resourceBindings"] === undefined ? [] : rec["resourceBindings"];
  if (!Array.isArray(resourceBindingsRaw)) {
    throw new Error("resourceBindings must be an array");
  }
  const stagedMigrationsRaw = rec["stagedMigrations"] === undefined ? [] : rec["stagedMigrations"];
  if (!Array.isArray(stagedMigrationsRaw)) {
    throw new Error("stagedMigrations must be an array");
  }
  const stagedFunctionsRaw = rec["stagedFunctions"] === undefined ? [] : rec["stagedFunctions"];
  if (!Array.isArray(stagedFunctionsRaw)) {
    throw new Error("stagedFunctions must be an array");
  }
  if (stagedFunctionsRaw.length > 128) {
    throw new Error("stagedFunctions exceeds maximum of 128 members");
  }
  const stagedFunctions = stagedFunctionsRaw.map(parseStagedFunctionBinding);
  const seenSlugs = new Set<string>();
  for (const fn of stagedFunctions) {
    if (seenSlugs.has(fn.slug)) {
      throw new Error(`Invalid or duplicate staged function slug '${fn.slug}'`);
    }
    seenSlugs.add(fn.slug);
  }
  const stagedFrontend = rec["stagedFrontend"] === null || rec["stagedFrontend"] === undefined
    ? null
    : parseStagedFrontendBinding(rec["stagedFrontend"]);
  let desiredSchedules: DesiredScheduleSpec[] | null = null;
  if (rec["desiredSchedules"] !== null && rec["desiredSchedules"] !== undefined) {
    if (!Array.isArray(rec["desiredSchedules"])) {
      throw new Error("desiredSchedules must be an array or null");
    }
    desiredSchedules = rec["desiredSchedules"].map(parseDesiredScheduleSpec);
  }
  const allowRemovedFunctions = rec["allowRemovedFunctions"] === undefined
    ? false
    : rec["allowRemovedFunctions"];
  if (typeof allowRemovedFunctions !== "boolean") {
    throw new Error("allowRemovedFunctions must be a boolean");
  }
  const allowDestructiveMigrations = rec["allowDestructiveMigrations"] === undefined
    ? false
    : rec["allowDestructiveMigrations"];
  if (typeof allowDestructiveMigrations !== "boolean") {
    throw new Error("allowDestructiveMigrations must be a boolean");
  }

  return {
    schema: PROJECT_RELEASE_APPLY_SCHEMA,
    mutationId,
    scope,
    expectedFunctionReleaseId,
    resourceBindings: resourceBindingsRaw.map(parseDeclaredResourceBinding),
    stagedMigrations: stagedMigrationsRaw.map(parseStagedMigrationPayload),
    stagedFunctions,
    stagedFrontend,
    desiredSchedules,
    allowRemovedFunctions,
    allowDestructiveMigrations,
    canary: parseCanaryPolicy(rec["canary"]),
  };
}

export function parseReleaseSagaCheckpoint(value: unknown): ReleaseSagaCheckpoint {
  const rec = asRecord(value, "ReleaseSagaCheckpoint");
  assertAllowedKeys(
    rec,
    [
      "schema",
      "step",
      "scopeSha256",
      "autoRollbackEligible",
      "childIds",
      "beforeSnapshot",
      "afterSnapshot",
      "canaryDeadlineIso",
      "failureReasonCode",
      "retainedExpandMigrations",
      "receiptDraft",
    ],
    [
      "schema",
      "step",
      "scopeSha256",
      "autoRollbackEligible",
      "childIds",
      "beforeSnapshot",
      "afterSnapshot",
      "canaryDeadlineIso",
      "failureReasonCode",
      "retainedExpandMigrations",
      "receiptDraft",
    ],
    "ReleaseSagaCheckpoint",
  );
  if (rec["schema"] !== PROJECT_RELEASE_CHECKPOINT_SCHEMA) {
    throw new Error("checkpoint schema tag is invalid");
  }
  const step = rec["step"];
  if (typeof step !== "string" || !VALID_SAGA_STEPS.includes(step as ReleaseSagaStep)) {
    throw new Error("checkpoint step is invalid");
  }
  if (typeof rec["autoRollbackEligible"] !== "boolean") {
    throw new Error("checkpoint autoRollbackEligible must be a boolean");
  }
  const childRec = asRecord(rec["childIds"], "checkpoint.childIds");
  assertAllowedKeys(
    childRec,
    ["functionActivationId", "frontendActivationId", "rollbackFunctionId", "rollbackFrontendId"],
    ["functionActivationId", "frontendActivationId", "rollbackFunctionId", "rollbackFrontendId"],
    "checkpoint.childIds",
  );
  const beforeRec = asRecord(rec["beforeSnapshot"], "checkpoint.beforeSnapshot");
  const afterRec = rec["afterSnapshot"] === null ? null : asRecord(rec["afterSnapshot"], "checkpoint.afterSnapshot");
  if (!Array.isArray(rec["retainedExpandMigrations"])) {
    throw new Error("checkpoint.retainedExpandMigrations must be an array");
  }
  return {
    schema: PROJECT_RELEASE_CHECKPOINT_SCHEMA,
    step: step as ReleaseSagaStep,
    scopeSha256: nonEmptyString(rec["scopeSha256"], "checkpoint.scopeSha256", SHA256_HEX),
    autoRollbackEligible: rec["autoRollbackEligible"],
    childIds: {
      functionActivationId: nonEmptyString(childRec["functionActivationId"], "functionActivationId", UUID_V4),
      frontendActivationId: nonEmptyString(childRec["frontendActivationId"], "frontendActivationId", UUID_V4),
      rollbackFunctionId: nonEmptyString(childRec["rollbackFunctionId"], "rollbackFunctionId", UUID_V4),
      rollbackFrontendId: nonEmptyString(childRec["rollbackFrontendId"], "rollbackFrontendId", UUID_V4),
    },
    beforeSnapshot: {
      functionReleaseId: nullableString(beforeRec["functionReleaseId"], "beforeSnapshot.functionReleaseId"),
      functionGeneration: integerInBounds(beforeRec["functionGeneration"], 0, Number.MAX_SAFE_INTEGER, "beforeSnapshot.functionGeneration"),
      functions: Array.isArray(beforeRec["functions"]) ? (beforeRec["functions"] as ActiveFunctionMemberPointer[]) : [],
      frontend: (beforeRec["frontend"] as ActiveFrontendPointer | null) ?? null,
      schedules: (beforeRec["schedules"] as DesiredScheduleSpec[] | null) ?? null,
      maxMigrationVersion: nullableString(beforeRec["maxMigrationVersion"], "beforeSnapshot.maxMigrationVersion"),
    },
    afterSnapshot: afterRec === null ? null : {
      functionReleaseId: nullableString(afterRec["functionReleaseId"], "afterSnapshot.functionReleaseId"),
      functionGeneration: integerInBounds(afterRec["functionGeneration"], 0, Number.MAX_SAFE_INTEGER, "afterSnapshot.functionGeneration"),
      functions: Array.isArray(afterRec["functions"]) ? (afterRec["functions"] as ActiveFunctionMemberPointer[]) : [],
      frontend: (afterRec["frontend"] as ActiveFrontendPointer | null) ?? null,
      schedules: (afterRec["schedules"] as DesiredScheduleSpec[] | null) ?? null,
      appliedMigrations: Array.isArray(afterRec["appliedMigrations"])
        ? afterRec["appliedMigrations"].map((item) => nonEmptyString(item, "appliedMigration"))
        : [],
      postrustReloadTier: nonEmptyString(afterRec["postrustReloadTier"], "afterSnapshot.postrustReloadTier"),
      reconciledResources: Array.isArray(afterRec["reconciledResources"])
        ? afterRec["reconciledResources"].map((item) => nonEmptyString(item, "reconciledResource"))
        : [],
    },
    canaryDeadlineIso: nullableString(rec["canaryDeadlineIso"], "canaryDeadlineIso"),
    failureReasonCode: nullableString(rec["failureReasonCode"], "failureReasonCode"),
    retainedExpandMigrations: rec["retainedExpandMigrations"].map((item) =>
      nonEmptyString(item, "retainedExpandMigration"),
    ),
    receiptDraft: parseReleaseReceipt(rec["receiptDraft"]),
  };
}

export function parseRustCutoverReceipt(value: unknown): RustCutoverReceipt {
  const rec = asRecord(value, "RustCutoverReceipt");
  assertAllowedKeys(
    rec,
    [
      "schema",
      "cutoverId",
      "executedAt",
      "downtimeMode",
      "quiescedBunMutations",
      "migratedProjects",
      "snapshotGeneration",
      "snapshotHmacSha256",
      "verifiedServices",
    ],
    [
      "schema",
      "cutoverId",
      "executedAt",
      "downtimeMode",
      "quiescedBunMutations",
      "migratedProjects",
      "snapshotGeneration",
      "snapshotHmacSha256",
      "verifiedServices",
    ],
    "RustCutoverReceipt",
  );
  if (rec["schema"] !== RUST_CUTOVER_RECEIPT_SCHEMA) {
    throw new Error("cutover receipt schema is invalid");
  }
  if (typeof rec["downtimeMode"] !== "boolean") {
    throw new Error("cutover receipt downtimeMode must be a boolean");
  }
  if (!Array.isArray(rec["migratedProjects"]) || !Array.isArray(rec["verifiedServices"])) {
    throw new Error("cutover receipt lists must be arrays");
  }
  const migratedProjects = rec["migratedProjects"].map((ref) =>
    nonEmptyString(ref, "migratedProject", OPERATIONAL_PROJECT_REF),
  );
  const verifiedServices = rec["verifiedServices"].map((svc) =>
    nonEmptyString(svc, "verifiedService"),
  );
  return {
    schema: RUST_CUTOVER_RECEIPT_SCHEMA,
    cutoverId: nonEmptyString(rec["cutoverId"], "cutoverId", UUID_V4),
    executedAt: nonEmptyString(rec["executedAt"], "executedAt"),
    downtimeMode: rec["downtimeMode"],
    quiescedBunMutations: integerInBounds(rec["quiescedBunMutations"], 0, Number.MAX_SAFE_INTEGER, "quiescedBunMutations"),
    migratedProjects,
    snapshotGeneration: integerInBounds(rec["snapshotGeneration"], 0, Number.MAX_SAFE_INTEGER, "snapshotGeneration"),
    snapshotHmacSha256: nonEmptyString(rec["snapshotHmacSha256"], "snapshotHmacSha256", SHA256_HEX),
    verifiedServices,
  };
}

function parseDollarTag(sql: string, start: number): string | null {
  if (sql[start] !== "$") return null;
  if (sql[start + 1] === "$") return "$$";
  const first = sql[start + 1];
  if (!first || !/[A-Za-z_]/.test(first)) return null;
  let idx = start + 2;
  while (idx < sql.length) {
    const ch = sql[idx]!;
    if (ch === "$") return sql.slice(start, idx + 1);
    if (!/[A-Za-z0-9_]/.test(ch)) return null;
    idx += 1;
  }
  return null;
}

/**
 * Mirrors `crates/contracts/src/migration_safety.rs::tokenize_top_level_sql_statements`
 * byte-for-byte on SQL comments (`--`, nested block comments), single-quoted strings,
 * double-quoted identifiers, and PL/pgSQL dollar-quoted function bodies.
 */
export function tokenizeTopLevelSqlStatements(sql: string): string[][] {
  const statements: string[][] = [];
  let currentStmt: string[] = [];
  let currentWord = "";
  let i = 0;

  const flushWord = (): void => {
    if (currentWord.length > 0) {
      currentStmt.push(currentWord);
      currentWord = "";
    }
  };

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      flushWord();
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      flushWord();
      i += 2;
      let depth = 1;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }

    if (ch === "'") {
      flushWord();
      currentStmt.push("<LITERAL>");
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      continue;
    }

    if (ch === "\"") {
      flushWord();
      i += 1;
      const start = i;
      while (i < sql.length) {
        if (sql[i] === "\"") {
          if (sql[i + 1] === "\"") {
            i += 2;
          } else {
            break;
          }
        } else {
          i += 1;
        }
      }
      const ident = sql.slice(start, i);
      if (ident.length > 0) currentStmt.push(`"${ident}"`);
      if (i < sql.length && sql[i] === "\"") i += 1;
      continue;
    }

    if (ch === "$") {
      const tag = parseDollarTag(sql, i);
      if (tag !== null) {
        flushWord();
        i += tag.length;
        const closeIdx = sql.indexOf(tag, i);
        i = closeIdx === -1 ? sql.length : closeIdx + tag.length;
        currentStmt.push("<DOLLAR_BODY>");
        continue;
      }
    }

    if (ch === ";") {
      flushWord();
      if (currentStmt.length > 0) {
        statements.push(currentStmt);
        currentStmt = [];
      }
      i += 1;
      continue;
    }

    if (ch === "(" || ch === ")" || ch === ",") {
      flushWord();
      currentStmt.push(ch);
      i += 1;
      continue;
    }

    if (/[A-Za-z0-9_]/.test(ch)) {
      currentWord += ch.toUpperCase();
    } else {
      flushWord();
    }
    i += 1;
  }

  flushWord();
  if (currentStmt.length > 0) {
    statements.push(currentStmt);
  }
  return statements;
}

function hasSubsequence(tokens: readonly string[], pattern: readonly string[]): boolean {
  if (pattern.length === 0 || tokens.length < pattern.length) return false;
  for (let idx = 0; idx <= tokens.length - pattern.length; idx += 1) {
    let matches = true;
    for (let j = 0; j < pattern.length; j += 1) {
      if (tokens[idx + j] !== pattern[j]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

function splitTopLevelAlterTableClauses(tokens: readonly string[]): string[][] {
  // Strip `ALTER TABLE [IF EXISTS] [ONLY] <table-name>` header before splitting comma-separated actions.
  let idx = 2;
  if (tokens[idx] === "IF" && tokens[idx + 1] === "EXISTS") idx += 2;
  if (tokens[idx] === "ONLY") idx += 1;
  // Advance past schema-qualified table tokens until we hit an ALTER TABLE action keyword.
  const ACTION_STARTERS = new Set([
    "ADD",
    "DROP",
    "ALTER",
    "RENAME",
    "VALIDATE",
    "ENABLE",
    "DISABLE",
    "FORCE",
    "NO",
    "OWNER",
    "SET",
    "RESET",
    "INHERIT",
    "ATTACH",
    "DETACH",
    "REPLICA",
    "CLUSTER",
  ]);
  while (idx < tokens.length && !ACTION_STARTERS.has(tokens[idx]!)) {
    idx += 1;
  }
  const clauses: string[][] = [];
  let current: string[] = [];
  let parenDepth = 0;
  for (let i = idx; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "(") {
      parenDepth += 1;
      current.push(tok);
    } else if (tok === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current.push(tok);
    } else if (tok === "," && parenDepth === 0) {
      if (current.length > 0) {
        clauses.push(current);
        current = [];
      }
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) {
    clauses.push(current);
  }
  return clauses;
}

const DESTRUCTIVE_DROP_TARGETS = new Set([
  "TABLE",
  "SCHEMA",
  "COLUMN",
  "TYPE",
  "DOMAIN",
  "SEQUENCE",
  "MATERIALIZED",
  "VIEW",
]);

export function classifyMigrationRollbackSafety(
  sqlBatches: readonly string[],
): MigrationSafetyClassification {
  const findings: DestructiveDdlFinding[] = [];
  let statementIndex = 0;

  for (const batch of sqlBatches) {
    for (const tokens of tokenizeTopLevelSqlStatements(batch)) {
      const first = tokens[0] ?? "";
      const second = tokens[1] ?? "";

      if (first === "TRUNCATE") {
        findings.push({
          statementIndex,
          ruleCode: "DESTRUCTIVE_TRUNCATE",
          summary: "TRUNCATE mutates existing table rows irreversibly",
        });
      } else if (first === "DROP" && second === "INDEX") {
        if (!tokens.includes("CONCURRENTLY")) {
          findings.push({
            statementIndex,
            ruleCode: "DESTRUCTIVE_DROP_INDEX_NON_CONCURRENT",
            summary: "DROP INDEX without CONCURRENTLY acquires AccessExclusiveLock",
          });
        }
      } else if (first === "DROP" && DESTRUCTIVE_DROP_TARGETS.has(second)) {
        const summaryLabel = second === "MATERIALIZED" ? "MATERIALIZED VIEW" : second;
        findings.push({
          statementIndex,
          ruleCode: `DESTRUCTIVE_DROP_${second}`,
          summary: `DROP ${summaryLabel} breaks backward compatibility for active code`,
        });
      } else if (first === "ALTER" && second === "TABLE") {
        for (const clause of splitTopLevelAlterTableClauses(tokens)) {
          const op = clause[0] ?? "";
          if (op === "RENAME") {
            findings.push({
              statementIndex,
              ruleCode: "DESTRUCTIVE_ALTER_RENAME",
              summary: "ALTER TABLE ... RENAME breaks previous release queries immediately",
            });
          } else if (op === "DROP") {
            const target = clause[1] ?? "";
            if (target !== "CONSTRAINT") {
              findings.push({
                statementIndex,
                ruleCode: "DESTRUCTIVE_ALTER_DROP_COLUMN",
                summary: "ALTER TABLE ... DROP removes columns still read by previous code",
              });
            }
          } else if (op === "ALTER") {
            let colHeaderEnd = 1;
            if (clause[colHeaderEnd] === "COLUMN") colHeaderEnd += 1;
            // Skip column identifier token
            const subAction = clause.slice(colHeaderEnd + 1);
            if (
              subAction[0] === "TYPE"
              || (subAction[0] === "SET" && subAction[1] === "DATA" && subAction[2] === "TYPE")
            ) {
              findings.push({
                statementIndex,
                ruleCode: "DESTRUCTIVE_ALTER_COLUMN_TYPE",
                summary: "ALTER COLUMN ... TYPE mutates wire/storage representation",
              });
            } else if (subAction[0] === "SET" && subAction[1] === "NOT" && subAction[2] === "NULL") {
              findings.push({
                statementIndex,
                ruleCode: "DESTRUCTIVE_SET_NOT_NULL",
                summary: "ALTER COLUMN ... SET NOT NULL rejects inserts from rolled-back code",
              });
            }
          } else if (op === "ADD") {
            const secondKw = clause[1] ?? "";
            if (secondKw !== "CONSTRAINT" && secondKw !== "PRIMARY" && secondKw !== "UNIQUE" && secondKw !== "FOREIGN" && secondKw !== "CHECK" && secondKw !== "EXCLUDE") {
              if (
                hasSubsequence(clause, ["NOT", "NULL"])
                && !clause.includes("DEFAULT")
                && !clause.includes("GENERATED")
              ) {
                findings.push({
                  statementIndex,
                  ruleCode: "DESTRUCTIVE_ADD_NOT_NULL_WITHOUT_DEFAULT",
                  summary: "ADD COLUMN ... NOT NULL without DEFAULT breaks previous inserts",
                });
              }
            }
          }
        }
      }
      statementIndex += 1;
    }
  }

  return {
    autoRollbackEligible: findings.length === 0,
    destructiveFindings: findings,
  };
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(entries.map(([key, item]) => [key, canonicalizeJson(item)]));
}

function canonicalSnapshotSigningBytes(snapshot: Omit<DataPlaneSnapshot, "signatureHmacSha256">): Buffer {
  const unsignedRecord: Record<string, unknown> = {
    schema: snapshot.schema,
    generation: snapshot.generation,
    issuedAt: snapshot.issuedAt,
    globalMaintenanceQuiesced: snapshot.globalMaintenanceQuiesced,
    tenants: snapshot.tenants,
  };
  return Buffer.from(JSON.stringify(canonicalizeJson(unsignedRecord)), "utf8");
}

export function signDataPlaneSnapshot(
  snapshot: Omit<DataPlaneSnapshot, "signatureHmacSha256">,
  signingKey: Buffer | string,
): DataPlaneSnapshot {
  const keyBuf = typeof signingKey === "string" ? Buffer.from(signingKey, "utf8") : signingKey;
  if (keyBuf.byteLength < 16) {
    throw new Error("snapshot signing key must be at least 16 bytes");
  }
  const signatureHmacSha256 = createHmac("sha256", keyBuf)
    .update(canonicalSnapshotSigningBytes(snapshot))
    .digest("hex");
  return {
    ...snapshot,
    signatureHmacSha256,
  };
}

export function verifyDataPlaneSnapshot(
  snapshot: DataPlaneSnapshot,
  signingKey: Buffer | string,
): boolean {
  if (snapshot.schema !== DATA_PLANE_SNAPSHOT_SCHEMA || !SHA256_HEX.test(snapshot.signatureHmacSha256)) {
    return false;
  }
  const keyBuf = typeof signingKey === "string" ? Buffer.from(signingKey, "utf8") : signingKey;
  if (keyBuf.byteLength < 16) {
    return false;
  }
  const expected = Buffer.from(snapshot.signatureHmacSha256, "hex");
  const actual = createHmac("sha256", keyBuf)
    .update(canonicalSnapshotSigningBytes(snapshot))
    .digest();
  return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual);
}

export function hashOpaqueApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function matchBackgroundRoute(patterns: readonly string[], requestPath: string): boolean {
  if (!requestPath.startsWith("/")) return false;
  return patterns.some((pattern) => {
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -2);
      return requestPath === prefix || requestPath.startsWith(`${prefix}/`);
    }
    return requestPath === pattern;
  });
}

export const RETIRED_GUC_REQUEST_JWT_CLAIM_FIELD_CODE = "RETIRED_GUC_REQUEST_JWT_CLAIM_FIELD" as const;

export interface SqlRuntimeCompatFinding {
  batchIndex: number;
  statementIndex: number;
  ruleCode: string;
  claimField: string;
  summary: string;
}

export interface SqlRuntimeCompatClassification {
  compatible: boolean;
  findings: SqlRuntimeCompatFinding[];
}

function splitTopLevelRawSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let stmtStart = 0;
  let hasContent = false;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "'") {
      hasContent = true;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") i += 2;
          else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "\"") {
      hasContent = true;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "\"") {
          if (sql[i + 1] === "\"") i += 2;
          else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "$") {
      const tag = parseDollarTag(sql, i);
      if (tag !== null) {
        hasContent = true;
        i += tag.length;
        const closeIdx = sql.indexOf(tag, i);
        i = closeIdx === -1 ? sql.length : closeIdx + tag.length;
        continue;
      }
    }
    if (ch === ";") {
      if (hasContent) {
        statements.push(sql.slice(stmtStart, i + 1).trim());
        hasContent = false;
      }
      i += 1;
      stmtStart = i;
      continue;
    }
    if (!/\s/.test(ch)) {
      hasContent = true;
    }
    i += 1;
  }

  if (hasContent) {
    statements.push(sql.slice(stmtStart).trim());
  }
  return statements;
}

function stripSqlCommentsPreservingLiteralsAndDollarBodies(sql: string): string {
  let out = "";
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") i += 2;
          else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      out += sql.slice(start, i);
      continue;
    }
    if (ch === "$") {
      const tag = parseDollarTag(sql, i);
      if (tag !== null) {
        out += tag;
        i += tag.length;
        const closeIdx = sql.indexOf(tag, i);
        if (closeIdx !== -1) {
          out += stripSqlCommentsPreservingLiteralsAndDollarBodies(sql.slice(i, closeIdx));
          out += tag;
          i = closeIdx + tag.length;
        } else {
          out += stripSqlCommentsPreservingLiteralsAndDollarBodies(sql.slice(i));
          i = sql.length;
        }
        continue;
      }
    }
    out += ch;
    i += 1;
  }

  return out;
}

function scanRetiredJwtClaimGucs(
  uncommentedSql: string,
  batchIndex: number,
  statementIndex: number,
  findings: SqlRuntimeCompatFinding[],
): void {
  const needle = "request.jwt.claim.";
  const lower = uncommentedSql.toLowerCase();
  let searchFrom = 0;

  while (searchFrom < lower.length) {
    const idx = lower.indexOf(needle, searchFrom);
    if (idx === -1) break;
    const fieldStart = idx + needle.length;
    let fieldEnd = fieldStart;
    while (fieldEnd < uncommentedSql.length && /[A-Za-z0-9_-]/.test(uncommentedSql[fieldEnd]!)) {
      fieldEnd += 1;
    }
    if (fieldEnd > fieldStart) {
      const claimField = uncommentedSql.slice(fieldStart, fieldEnd);
      findings.push({
        batchIndex,
        statementIndex,
        ruleCode: RETIRED_GUC_REQUEST_JWT_CLAIM_FIELD_CODE,
        claimField,
        summary: `Retired PostgREST v9 GUC 'request.jwt.claim.${claimField}' detected; replace with (current_setting('request.jwt.claims', true)::jsonb ->> '${claimField}') or auth.uid() / auth.jwt()`,
      });
    }
    searchFrom = Math.max(fieldEnd, fieldStart + 1);
  }
}

export function classifySqlRuntimeCompat(
  sqlBatches: readonly string[],
): SqlRuntimeCompatClassification {
  const findings: SqlRuntimeCompatFinding[] = [];
  let statementIndex = 0;

  for (let batchIndex = 0; batchIndex < sqlBatches.length; batchIndex += 1) {
    const batch = sqlBatches[batchIndex]!;
    const rawStatements = splitTopLevelRawSqlStatements(batch);
    if (rawStatements.length === 0) {
      const cleaned = stripSqlCommentsPreservingLiteralsAndDollarBodies(batch);
      scanRetiredJwtClaimGucs(cleaned, batchIndex, statementIndex, findings);
      continue;
    }
    for (const rawStmt of rawStatements) {
      const cleaned = stripSqlCommentsPreservingLiteralsAndDollarBodies(rawStmt);
      scanRetiredJwtClaimGucs(cleaned, batchIndex, statementIndex, findings);
      statementIndex += 1;
    }
  }

  return {
    compatible: findings.length === 0,
    findings,
  };
}
