import { readDeliveryManifest, readVerifiedDeliveryFiles } from "./delivery-artifact";
import { canonical, digest as sha256 } from "./delivery-files";
import type { DeliveryObject } from "./delivery-build-schema";
import { readDeliveryMigrationArchive } from "./delivery-migration-archive";
import { readApplicationDevelopmentContext } from "./delivery-context";
import { verifySelfContainedZeroEvalBundle } from "./zero-eval-bundle";

/** Build evidence only; this does not attest deployment, health or rollback safety. */
export const RELEASE_EVIDENCE_SCHEMA = "supacloud.release-evidence.v1";
const AOT_METADATA_MAX_BYTES = 65_536;
const APP_MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type ReleaseEvidenceErrorCode = "RELEASE_EVIDENCE_INVALID" | "RELEASE_EVIDENCE_TARGET_NOT_FOUND";

export class ReleaseEvidenceError extends Error {
  constructor(readonly code: ReleaseEvidenceErrorCode) {
    super(code);
    this.name = "ReleaseEvidenceError";
  }
}

export interface ReleaseEvidence {
  schema: typeof RELEASE_EVIDENCE_SCHEMA;
  correlation: "verified-build-snapshot";
  deploymentVerified: false;
  target: string;
  build: {
    producer: string;
    deploymentReady: false;
    manifestSha256: string;
    objectId: string;
    entryKind: DeliveryObject["entryKind"];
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(bytes: Buffer, maxBytes: number): Record<string, unknown> {
  if (bytes.length > maxBytes) throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
  const parsed: unknown = JSON.parse(utf8Decoder.decode(bytes));
  if (!isPlainRecord(parsed)) throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
  return parsed;
}

function readAotEvidence(
  verifiedFiles: ReadonlyMap<string, Buffer>,
  hasAotJson: boolean,
  hasAotTs: boolean,
): ReleaseEvidence["aot"] {
  if (!hasAotJson) {
    return {
      status: "absent",
      zeroEvalVerified: true,
      hostTarget: null,
      aotProfile: null,
      pureAot: false,
      pureAotCompatible: false,
      hasAotTsEntrypoint: hasAotTs,
      aotFallbackCount: 0,
      recommendedDeliveryTier: "js-bundle",
    };
  }
  const bytes = verifiedFiles.get("bundle/aot.json");
  if (!bytes) throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
  const parsed = parseJsonRecord(bytes, AOT_METADATA_MAX_BYTES);
  const schemaVersion = parsed["schemaVersion"];
  const hostTarget = parsed["hostTarget"];
  const aotProfile = parsed["aotProfile"];
  const pureAot = parsed["pureAot"];
  const pureAotCompatible = parsed["pureAotCompatible"];
  const hasAotTsEntrypoint = parsed["hasAotTsEntrypoint"];
  const aotFallbackCount = parsed["aotFallbackCount"];
  if (
    schemaVersion !== 1
    || typeof hostTarget !== "string"
    || !(aotProfile === null || typeof aotProfile === "string")
    || typeof pureAot !== "boolean"
    || typeof pureAotCompatible !== "boolean"
    || typeof hasAotTsEntrypoint !== "boolean"
    || typeof aotFallbackCount !== "number"
    || !Number.isSafeInteger(aotFallbackCount)
    || aotFallbackCount < 0
    || hasAotTsEntrypoint !== hasAotTs
    || pureAotCompatible !== (aotFallbackCount === 0 && hostTarget === "bun-native")
  ) {
    throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
  }
  return {
    status: "present",
    zeroEvalVerified: true,
    hostTarget,
    aotProfile,
    pureAot,
    pureAotCompatible,
    hasAotTsEntrypoint,
    aotFallbackCount,
    recommendedDeliveryTier: pureAotCompatible && hasAotTsEntrypoint ? "native-aot" : "js-bundle",
  };
}

function readGovernanceEvidence(
  verifiedFiles: ReadonlyMap<string, Buffer>,
  hasAppManifest: boolean,
): ReleaseEvidence["governance"] {
  if (!hasAppManifest) {
    return {
      status: "absent",
      commands: 0,
      jobs: 0,
      requiredCapabilities: {
        authorize: false,
        idempotency: false,
        transaction: false,
        audit: false,
        rpc: [],
      },
    };
  }
  const bytes = verifiedFiles.get("bundle/app.manifest.json");
  if (!bytes) throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
  const parsed = parseJsonRecord(bytes, APP_MANIFEST_MAX_BYTES);
  const executionPlan = parsed["executionPlan"];
  if (parsed["version"] !== 1 || !isPlainRecord(executionPlan) || !Array.isArray(executionPlan["modules"])) {
    throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
  }
  let commands = 0;
  let jobs = 0;
  let authorize = false;
  let idempotency = false;
  let transaction = false;
  let audit = false;
  const rpcSet = new Set<string>();
  for (const mod of executionPlan["modules"]) {
    if (!isPlainRecord(mod) || !Array.isArray(mod["commands"]) || !Array.isArray(mod["jobs"])) {
      throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
    }
    commands += mod["commands"].length;
    jobs += mod["jobs"].length;
    for (const cmd of mod["commands"]) {
      if (!isPlainRecord(cmd)) throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
      const reqCaps = isPlainRecord(cmd["requiredCapabilities"]) ? cmd["requiredCapabilities"] : undefined;
      if (reqCaps?.["permission"] === true) authorize = true;
      if (reqCaps?.["idempotency"] === true || cmd["idempotency"] === "required") idempotency = true;
      if (reqCaps?.["transaction"] === true || cmd["transaction"] === "required") transaction = true;
      if (reqCaps?.["audit"] === true || (typeof cmd["audit"] === "string" && cmd["audit"].length > 0)) audit = true;
      if (typeof cmd["adapter"] === "string" && cmd["adapter"].length > 0) rpcSet.add(cmd["adapter"]);
      if (Array.isArray(cmd["branches"])) {
        for (const branch of cmd["branches"]) {
          if (isPlainRecord(branch) && typeof branch["rpc"] === "string" && branch["rpc"].length > 0) {
            rpcSet.add(branch["rpc"]);
          }
        }
      }
    }
  }
  if (commands > 0) authorize = true;
  return {
    status: "present",
    commands,
    jobs,
    requiredCapabilities: {
      authorize,
      idempotency,
      transaction,
      audit,
      rpc: [...rpcSet].sort(),
    },
  };
}

const rollback = Object.freeze({
  application: "Activate the previous immutable release; the current object stays addressable.",
  database: "Apply the reviewed migration repair path; destructive changes still require explicit operator handling.",
  storage: "Restore the referenced object version; release evidence does not attest stored bytes.",
});

/**
 * Read one bounded manifest, verify its selected object, and correlate every
 * secondary reader to that exact object. Missing optional metadata is different
 * from invalid metadata: any integrity, schema, UTF-8 or target failure is fatal.
 */
export async function createReleaseEvidence(manifestPath: string, target: string): Promise<ReleaseEvidence> {
  try {
    const { root, manifest } = await readDeliveryManifest(manifestPath);
    const object = manifest.objects.find(candidate => candidate.name === target);
    if (!object) throw new ReleaseEvidenceError("RELEASE_EVIDENCE_TARGET_NOT_FOUND");
    const planned = manifest.plan.targets.find(candidate => candidate.name === target);
    if (!planned) throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
    const hasAotTs = object.files.some(file => file.path === "bundle/index.aot.ts");
    const hasAotJson = object.files.some(file => file.path === "bundle/aot.json");
    const hasAppManifest = object.files.some(file => file.path === "bundle/app.manifest.json");
    const selectedPaths = new Set<string>([
      "bundle/index.js",
      ...(hasAotTs ? ["bundle/index.aot.ts"] : []),
      ...(hasAotJson ? ["bundle/aot.json"] : []),
      ...(hasAppManifest ? ["bundle/app.manifest.json"] : []),
    ]);
    // Verify the entire inventory and scan executable entrypoints for zero-eval compliance.
    const verifiedFiles = await readVerifiedDeliveryFiles(root, object, planned, selectedPaths);
    const indexBytes = verifiedFiles.get("bundle/index.js");
    if (!indexBytes) throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
    verifySelfContainedZeroEvalBundle(utf8Decoder.decode(indexBytes), {
      label: `release-evidence:${target}:bundle/index.js`,
    });
    if (hasAotTs) {
      const aotTsBytes = verifiedFiles.get("bundle/index.aot.ts");
      if (!aotTsBytes) throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
      verifySelfContainedZeroEvalBundle(utf8Decoder.decode(aotTsBytes), {
        label: `release-evidence:${target}:bundle/index.aot.ts`,
      });
    }
    const aot = readAotEvidence(verifiedFiles, hasAotJson, hasAotTs);
    const governance = readGovernanceEvidence(verifiedFiles, hasAppManifest);

    let contract: ReleaseEvidence["contract"] = {
      status: "absent", schema: null, resources: 0, diagnostics: { errors: 0, warnings: 0 },
    };
    if (object.files.some(file => file.path === "bundle/application-development.json")) {
      const delivered = await readApplicationDevelopmentContext(manifestPath, target);
      if (delivered.delivery.target !== target || delivered.delivery.objectId !== object.objectId) {
        throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
      }
      contract = {
        status: "present", schema: delivered.context.schema,
        resources: delivered.context.resources.length,
        diagnostics: {
          errors: delivered.context.diagnostics.filter(diagnostic => diagnostic.severity === "error").length,
          warnings: delivered.context.diagnostics.filter(diagnostic => diagnostic.severity === "warn").length,
        },
      };
    }

    const archive = await readDeliveryMigrationArchive(manifestPath, target);
    if (archive.target !== target || archive.objectId !== object.objectId) {
      throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
    }
    const migrations: ReleaseEvidence["migrations"] = {
      status: archive.migrations.length > 0 ? "present" : "absent",
      count: archive.migrations.length,
      latestVersion: archive.migrations.at(-1)?.version ?? null,
      executionPerformed: false, compatibility: "not-proven", dataRecovery: "separate-required",
    };
    return {
      schema: RELEASE_EVIDENCE_SCHEMA,
      correlation: "verified-build-snapshot", deploymentVerified: false, target,
      build: {
        producer: manifest.producer, deploymentReady: false,
        manifestSha256: sha256(canonical(manifest)), objectId: object.objectId,
        entryKind: object.entryKind, entrypoint: object.entrypoint,
        files: object.files.length, bytes: object.files.reduce((total, file) => total + file.bytes, 0),
      },
      contract, aot, governance, migrations, rollback,
      notes: [
        "Local artifact integrity only: this is not signed provenance, deployment success, runtime health or an account identity.",
        "Source-control commit, environment binding version and activation identity are not embedded in this document.",
      ],
    };
  } catch (error) {
    if (error instanceof ReleaseEvidenceError) throw error;
    // Do not expose filesystem paths, rejected metadata or exception payloads.
    throw new ReleaseEvidenceError("RELEASE_EVIDENCE_INVALID");
  }
}

export function formatReleaseEvidence(evidence: ReleaseEvidence): string {
  const required = evidence.governance.requiredCapabilities;
  return [
    `RELEASE ${evidence.target} (${evidence.build.objectId.slice(0, 12)})`,
    `  producer:   ${evidence.build.producer}`,
    `  manifest:   ${evidence.build.manifestSha256.slice(0, 12)} (${evidence.build.files} file(s), ${evidence.build.bytes} byte(s))`,
    `  entry:      ${evidence.build.entryKind} -> ${evidence.build.entrypoint}`,
    `  contract:   ${evidence.contract.status}${evidence.contract.schema ? ` (${evidence.contract.schema})` : ""}` +
      (evidence.contract.status === "present"
        ? ` resources=${evidence.contract.resources} errors=${evidence.contract.diagnostics.errors} warnings=${evidence.contract.diagnostics.warnings}`
        : ""),
    `  aot:        ${evidence.aot.status} zeroEval=${String(evidence.aot.zeroEvalVerified)} tier=${evidence.aot.recommendedDeliveryTier}` +
      (evidence.aot.status === "present"
        ? ` profile=${evidence.aot.aotProfile ?? "none"} pureAot=${String(evidence.aot.pureAot)} compatible=${String(evidence.aot.pureAotCompatible)} fallbacks=${evidence.aot.aotFallbackCount}`
        : ""),
    `  governance: ${evidence.governance.status}` +
      (evidence.governance.status === "present"
        ? ` commands=${evidence.governance.commands} jobs=${evidence.governance.jobs} authorize=${String(required.authorize)} idempotency=${String(required.idempotency)} transaction=${String(required.transaction)} audit=${String(required.audit)}${required.rpc.length > 0 ? ` rpc=${required.rpc.join(",")}` : ""}`
        : ""),
    `  migrations: ${evidence.migrations.status}${evidence.migrations.status === "present"
      ? ` count=${evidence.migrations.count} latest=${evidence.migrations.latestVersion}` : ""}`,
    `  rollback:   app: ${evidence.rollback.application}`,
    `              db:  ${evidence.rollback.database}`,
    `              storage: ${evidence.rollback.storage}`,
    "",
    ...evidence.notes.map(note => `  note: ${note}`),
  ].join("\n");
}
