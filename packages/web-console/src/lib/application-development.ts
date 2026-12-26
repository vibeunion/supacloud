import {
  APPLICATION_DEVELOPMENT_ARCHIVE_MAX_BYTES,
  APPLICATION_DEVELOPMENT_LIMITS,
  parseDevelopmentContext,
  type DevelopmentContext,
} from "../../../delivery/src/application-development";
import { requestValidatedJson } from "./validated-json";
import { validApplicationScope, type ApplicationScope } from "./application-dashboard";

// The private console is built with the repository's browser-safe delivery contract.
export { type DevelopmentContext };
export const developmentLimits = APPLICATION_DEVELOPMENT_LIMITS;
export const developmentCorrelation = "verified-build-snapshot";
export type DevelopmentModule = DevelopmentContext["modules"][number];
export type DevelopmentRoute = DevelopmentContext["routes"][number];
export type DevelopmentCommand = DevelopmentContext["commands"][number];
export type DevelopmentJob = DevelopmentContext["jobs"][number];
export type DevelopmentResource = DevelopmentContext["resources"][number];
export type DevelopmentResourceUse = DevelopmentCommand["resources"][number];
export type DevelopmentResourceUseEntry = DevelopmentContext["resourceUses"][number];
export type DevelopmentDiagnostic = DevelopmentContext["diagnostics"][number];
export interface ReleaseEvidenceSummary {
  schema: "supacloud.release-evidence.v1";
  correlation: "verified-build-snapshot";
  deploymentVerified: false;
  target: string;
  build: {
    producer: string;
    deploymentReady: false;
    manifestSha256: string;
    objectId: string;
    entryKind: string;
    entrypoint: "bundle/index.js";
    files: number;
    bytes: number;
  };
  contract: {
    status: "present" | "absent";
    schema: string | null;
    resources: number;
    diagnostics: { errors: number; warnings: number };
  };
  aot: {
    status: "present" | "absent";
    zeroEvalVerified: true;
    hostTarget: string | null;
    aotProfile: string | null;
    pureAot: boolean;
    pureAotCompatible: boolean;
    hasAotTsEntrypoint: boolean;
    aotFallbackCount: number;
    recommendedDeliveryTier: "js-bundle" | "native-aot";
  };
  governance: {
    status: "present" | "absent";
    commands: number;
    jobs: number;
    requiredCapabilities: {
      authorize: boolean;
      idempotency: boolean;
      transaction: boolean;
      audit: boolean;
      rpc: string[];
    };
  };
  migrations: {
    status: "present" | "absent";
    count: number;
    latestVersion: string | null;
    executionPerformed: false;
    compatibility: "not-proven";
    dataRecovery: "separate-required";
  };
  rollback: {
    application: string;
    database: string;
    storage: string;
  };
  notes: string[];
}

export interface ApplicationDevelopmentResponse {
  project_ref: string; application_id: string; release_id: string;
  target: string; object_id: string;
  correlation: typeof developmentCorrelation;
  context: DevelopmentContext;
  release_evidence?: ReleaseEvidenceSummary;
}

function requireValue(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid application development response");
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function hash(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[a-f0-9]{64}$/.test(value);
}
function validTarget(value: string): boolean {
  return /^[a-z][a-z0-9-]{0,62}$/.test(value) && !/[\s\u0000-\u001f\u007f]/.test(value);
}
function validScope(scope: ApplicationScope): boolean {
  return validApplicationScope(scope)
    && [scope.ref, scope.application, scope.environment].every(value => !/[\u0000-\u001f\u007f]/.test(value));
}
function isPresentOrAbsent(value: unknown): value is "present" | "absent" {
  return value === "present" || value === "absent";
}

export function parseReleaseEvidenceSummary(
  value: unknown, expectedTarget: string, expectedObjectId: string,
): ReleaseEvidenceSummary {
  requireValue(isRecord(value));
  requireValue(
    value.schema === "supacloud.release-evidence.v1"
      && value.correlation === developmentCorrelation
      && value.deploymentVerified === false
      && value.target === expectedTarget,
  );
  requireValue(isRecord(value.build) && isRecord(value.contract) && isRecord(value.aot)
    && isRecord(value.governance) && isRecord(value.migrations) && isRecord(value.rollback));
  const build = value.build;
  requireValue(
    typeof build.producer === "string" && build.producer.length > 0
      && build.deploymentReady === false
      && hash(build.manifestSha256)
      && hash(build.objectId) && build.objectId === expectedObjectId
      && typeof build.entryKind === "string" && build.entryKind.length > 0
      && build.entrypoint === "bundle/index.js"
      && Number.isSafeInteger(build.files) && Number(build.files) >= 0
      && Number.isSafeInteger(build.bytes) && Number(build.bytes) >= 0,
  );
  const contract = value.contract;
  requireValue(
    isPresentOrAbsent(contract.status)
      && (contract.schema === null || typeof contract.schema === "string")
      && Number.isSafeInteger(contract.resources) && Number(contract.resources) >= 0
      && isRecord(contract.diagnostics)
      && Number.isSafeInteger(contract.diagnostics.errors) && Number(contract.diagnostics.errors) >= 0
      && Number.isSafeInteger(contract.diagnostics.warnings) && Number(contract.diagnostics.warnings) >= 0,
  );
  const aot = value.aot;
  requireValue(
    isPresentOrAbsent(aot.status)
      && aot.zeroEvalVerified === true
      && (aot.hostTarget === null || typeof aot.hostTarget === "string")
      && (aot.aotProfile === null || typeof aot.aotProfile === "string")
      && typeof aot.pureAot === "boolean"
      && typeof aot.pureAotCompatible === "boolean"
      && typeof aot.hasAotTsEntrypoint === "boolean"
      && Number.isSafeInteger(aot.aotFallbackCount) && Number(aot.aotFallbackCount) >= 0
      && (aot.recommendedDeliveryTier === "js-bundle" || aot.recommendedDeliveryTier === "native-aot"),
  );
  const governance = value.governance;
  requireValue(
    isPresentOrAbsent(governance.status)
      && Number.isSafeInteger(governance.commands) && Number(governance.commands) >= 0
      && Number.isSafeInteger(governance.jobs) && Number(governance.jobs) >= 0
      && isRecord(governance.requiredCapabilities)
      && typeof governance.requiredCapabilities.authorize === "boolean"
      && typeof governance.requiredCapabilities.idempotency === "boolean"
      && typeof governance.requiredCapabilities.transaction === "boolean"
      && typeof governance.requiredCapabilities.audit === "boolean"
      && Array.isArray(governance.requiredCapabilities.rpc)
      && governance.requiredCapabilities.rpc.every(item => typeof item === "string"),
  );
  const migrations = value.migrations;
  requireValue(
    isPresentOrAbsent(migrations.status)
      && Number.isSafeInteger(migrations.count) && Number(migrations.count) >= 0
      && (migrations.latestVersion === null || typeof migrations.latestVersion === "string")
      && migrations.executionPerformed === false
      && migrations.compatibility === "not-proven"
      && migrations.dataRecovery === "separate-required",
  );
  const rollback = value.rollback;
  requireValue(
    typeof rollback.application === "string"
      && typeof rollback.database === "string"
      && typeof rollback.storage === "string"
      && Array.isArray(value.notes)
      && value.notes.every(note => typeof note === "string"),
  );
  return {
    schema: "supacloud.release-evidence.v1",
    correlation: developmentCorrelation,
    deploymentVerified: false,
    target: expectedTarget,
    build: {
      producer: build.producer as string,
      deploymentReady: false,
      manifestSha256: build.manifestSha256,
      objectId: build.objectId,
      entryKind: build.entryKind as string,
      entrypoint: "bundle/index.js",
      files: build.files as number,
      bytes: build.bytes as number,
    },
    contract: {
      status: contract.status,
      schema: contract.schema as string | null,
      resources: contract.resources as number,
      diagnostics: {
        errors: (contract.diagnostics as Record<string, unknown>).errors as number,
        warnings: (contract.diagnostics as Record<string, unknown>).warnings as number,
      },
    },
    aot: {
      status: aot.status,
      zeroEvalVerified: true,
      hostTarget: aot.hostTarget as string | null,
      aotProfile: aot.aotProfile as string | null,
      pureAot: aot.pureAot as boolean,
      pureAotCompatible: aot.pureAotCompatible as boolean,
      hasAotTsEntrypoint: aot.hasAotTsEntrypoint as boolean,
      aotFallbackCount: aot.aotFallbackCount as number,
      recommendedDeliveryTier: aot.recommendedDeliveryTier as "js-bundle" | "native-aot",
    },
    governance: {
      status: governance.status,
      commands: governance.commands as number,
      jobs: governance.jobs as number,
      requiredCapabilities: {
        authorize: governance.requiredCapabilities.authorize as boolean,
        idempotency: governance.requiredCapabilities.idempotency as boolean,
        transaction: governance.requiredCapabilities.transaction as boolean,
        audit: governance.requiredCapabilities.audit as boolean,
        rpc: [...(governance.requiredCapabilities.rpc as string[])],
      },
    },
    migrations: {
      status: migrations.status,
      count: migrations.count as number,
      latestVersion: migrations.latestVersion as string | null,
      executionPerformed: false,
      compatibility: "not-proven",
      dataRecovery: "separate-required",
    },
    rollback: {
      application: rollback.application as string,
      database: rollback.database as string,
      storage: rollback.storage as string,
    },
    notes: [...(value.notes as string[])],
  };
}

export function parseApplicationDevelopment(
  value: unknown, scope: ApplicationScope, releaseId: string, target: string, expectedObjectId?: string,
): ApplicationDevelopmentResponse {
  requireValue(isRecord(value));
  const row = value;
  requireValue(validScope(scope) && validTarget(target) && hash(releaseId)
    && row.project_ref === scope.ref && row.application_id === scope.application
    && row.release_id === releaseId && row.target === target
    && hash(row.object_id) && row.correlation === developmentCorrelation
    && (expectedObjectId === undefined || (hash(expectedObjectId) && row.object_id === expectedObjectId)));
  const context = parseDevelopmentContext(row.context);
  const releaseEvidence = row.release_evidence === undefined
    ? undefined
    : parseReleaseEvidenceSummary(row.release_evidence, target, row.object_id);
  // Return only validated fields and a detached contract, never the raw response.
  return {
    project_ref: scope.ref, application_id: scope.application, release_id: releaseId,
    target, object_id: row.object_id, correlation: developmentCorrelation, context,
    ...(releaseEvidence === undefined ? {} : { release_evidence: releaseEvidence }),
  };
}

type Request = (url: string, init: RequestInit) => Promise<Response>;
export function loadApplicationDevelopment(
  scope: ApplicationScope, releaseId: string, target: string, request: Request, signal: AbortSignal,
  expectedObjectId?: string,
) {
  const selected = { ref: scope.ref, application: scope.application, environment: scope.environment };
  requireValue(validScope(selected) && hash(releaseId) && validTarget(target)
    && (expectedObjectId === undefined || hash(expectedObjectId)));
  const url = `/v1/projects/${encodeURIComponent(selected.ref)}/applications/${encodeURIComponent(selected.application)}`
    + `/releases/${encodeURIComponent(releaseId)}/development?target=${encodeURIComponent(target)}`;
  return requestValidatedJson(url, request,
    value => parseApplicationDevelopment(value, selected, releaseId, target, expectedObjectId),
    { signal, cache: "no-store" }, { maxBytes: APPLICATION_DEVELOPMENT_ARCHIVE_MAX_BYTES + 4096 });
}
