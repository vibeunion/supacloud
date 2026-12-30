import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { checkProject } from "./compile";
import { checkMigrationDependencies, resolveMigrationDependencies } from "./migration-policy";
import {
  diffOpenApiDocuments,
  loadGeneratedOpenApiDocument,
  parseOpenApiDocument,
  readOpenApiJson,
  serializeOpenApiJson,
  type OpenApiDiffResult,
  type OpenApiDocument,
} from "./openapi-tools";
import type { CompileOptions, Diagnostic } from "./types";

const execFileAsync = promisify(execFile);

export type MigrationAssessmentStatus =
  | "compatible"
  | "needs-review"
  | "breaking"
  | "unsupported"
  | "not-proven";

export type MigrationRenderMode = "unspecified" | "browser" | "ssr" | "edge" | "trusted-server";

export interface MigrationAssessmentFinding {
  code: string;
  status: MigrationAssessmentStatus;
  message: string;
  evidence?: string;
  remediation?: string;
}

export interface MigrationAssessmentOptions {
  projectDir: string;
  compile: CompileOptions;
  baselineOpenApiPath?: string;
  baselineGitRef?: string;
  currentOpenApiPath?: string;
  renderMode?: MigrationRenderMode;
}

export interface MigrationAssessmentResult {
  version: 1;
  ok: boolean;
  status: MigrationAssessmentStatus;
  readOnly: true;
  writesPerformed: false;
  rendering: {
    selected: MigrationRenderMode;
    ssrRequired: false;
    supportedModes: readonly ["browser", "ssr", "edge", "trusted-server"];
    guidance: string;
  };
  dependencies: {
    expected: Readonly<Record<string, string>>;
    problems: string[];
  };
  compiler: {
    upToDate: boolean;
    diagnostics: Diagnostic[];
    mismatches: string[];
  };
  artifacts: {
    contractsManifest: {
      path: string;
      present: boolean;
      sha256?: string;
      version?: number;
      commands?: number;
      jobs?: number;
      routes?: number;
      permissions?: number;
      features?: number;
    };
    openApi?: {
      baselinePath: string;
      baselineSha256: string;
      currentPath: string;
      currentSha256: string;
      diff: OpenApiDiffResult;
    };
  };
  findings: MigrationAssessmentFinding[];
}

const STATUS_PRIORITY: Record<MigrationAssessmentStatus, number> = {
  compatible: 0,
  "needs-review": 1,
  "not-proven": 2,
  unsupported: 3,
  breaking: 4,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function arrayLength(value: unknown): number | undefined {
  return Array.isArray(value) ? value.length : undefined;
}

function safeField(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function validFeaturePersistence(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const boundary = value["boundary"];
  const receipt = value["receipt"];
  const reconciliation = value["reconciliation"];
  if (boundary === "database") {
    const fields = [value["tenantField"], value["versionField"], value["stateField"]];
    return value["optimisticLock"] === "required"
      && fields.every(safeField)
      && new Set(fields).size === 3
      && receipt === "required"
      && reconciliation === "none";
  }
  if (boundary === "external") {
    return value["optimisticLock"] === "none"
      && value["versionField"] === undefined
      && value["tenantField"] === undefined
      && value["stateField"] === undefined
      && receipt === "required"
      && reconciliation === "required";
  }
  return false;
}

function validCommandInventory(value: unknown): value is unknown[] {
  const names = new Set<string>();
  const classes = new Set<string>();
  return Array.isArray(value) && value.every((command) => {
    if (!isRecord(command)
      || typeof command["name"] !== "string" || command["name"].trim() === ""
      || typeof command["className"] !== "string" || command["className"].trim() === ""
      || typeof command["module"] !== "string" || command["module"].trim() === ""
      || typeof command["permission"] !== "string" || command["permission"].trim() === ""
      || (command["transaction"] !== "required" && command["transaction"] !== "none")
      || (command["idempotency"] !== "required" && command["idempotency"] !== "none")
      || (command["tenantScope"] !== undefined
        && command["tenantScope"] !== "required" && command["tenantScope"] !== "none")) return false;
    if (names.has(command["name"]) || classes.has(command["className"])) return false;
    if (command["rpc"] !== undefined
      && (typeof command["rpc"] !== "string" || command["rpc"].trim() === "")) return false;
    if (command["auditEvent"] !== undefined
      && (typeof command["auditEvent"] !== "string" || command["auditEvent"].trim() === "")) return false;
    names.add(command["name"]);
    classes.add(command["className"]);
    return true;
  });
}

function validFeatureInventory(
  value: unknown,
  jobs: readonly unknown[],
  commands: readonly unknown[],
  routes: readonly unknown[],
  rpc: readonly unknown[],
): value is unknown[] {
  const featureNames = new Set<string>();
  return Array.isArray(value) && value.every((feature) => {
    if (!isRecord(feature) || typeof feature["name"] !== "string" || feature["name"].trim() === "") return false;
    if (featureNames.has(feature["name"])) return false;
    featureNames.add(feature["name"]);
    if (feature["tenantField"] !== undefined && !safeField(feature["tenantField"])) return false;
    const states = feature["states"];
    const transitions = feature["transitions"];
    if (!Array.isArray(states) || states.length === 0
      || states.some((state) => typeof state !== "string" || state.trim() === "")
      || new Set(states).size !== states.length
      || !Array.isArray(transitions)) return false;
    const transitionNames = new Set<string>();
    return transitions.every((transition) => {
      if (!isRecord(transition)
        || typeof transition["name"] !== "string" || transition["name"].trim() === ""
        || typeof transition["from"] !== "string" || !states.includes(transition["from"])
        || typeof transition["to"] !== "string" || !states.includes(transition["to"])) return false;
      if (transitionNames.has(transition["name"])) return false;
      transitionNames.add(transition["name"]);
      const persistence = transition["persistence"];
      if (persistence !== undefined) {
        if (!isRecord(persistence) || !validFeaturePersistence(persistence)) return false;
        if (typeof transition["command"] !== "string" || transition["command"].trim() === ""
          || typeof transition["permission"] !== "string" || transition["permission"].trim() === "") return false;
        if (persistence["boundary"] === "database"
          && feature["tenantField"] !== persistence["tenantField"]) return false;
      }
      const commandName = transition["command"];
      const command = commandName === undefined ? undefined : commands.find((candidate) =>
        isRecord(candidate) && (candidate["name"] === commandName || candidate["className"] === commandName),
      );
      if (commandName !== undefined) {
        if (!isRecord(command)) return false;
        if (transition["permission"] !== undefined && command["permission"] !== transition["permission"]) return false;
        if (transition["transaction"] !== undefined && command["transaction"] !== transition["transaction"]) return false;
        if (transition["idempotency"] !== undefined && command["idempotency"] !== transition["idempotency"]) return false;
        if (transition["audit"] !== undefined && command["auditEvent"] !== transition["audit"]) return false;
        if (persistence !== undefined) {
          const adapter = command["rpc"];
          if (typeof adapter !== "string" || adapter.trim() === ""
            || !rpc.some((candidate) => isRecord(candidate)
              && candidate["command"] === command["name"] && candidate["adapter"] === adapter)
            || command["idempotency"] !== "required"
            || command["tenantScope"] !== "required"
            || typeof command["auditEvent"] !== "string" || command["auditEvent"].trim() === "") return false;
          const expectedTransaction = persistence["boundary"] === "database" ? "required" : "none";
          if (command["transaction"] !== expectedTransaction) return false;
        }
      }
      const routeName = transition["route"];
      const routeBinding = transition["routeBinding"];
      if (routeBinding !== undefined && routeBinding !== "command" && routeBinding !== "controller") return false;
      if (routeName !== undefined) {
        const route = routes.find((candidate) => isRecord(candidate)
          && `${candidate["method"]} ${candidate["path"]}` === routeName);
        if (!isRecord(route)) return false;
        if (routeBinding === "controller") {
          if (route["command"] !== undefined) return false;
        } else {
          if (typeof route["command"] !== "string") return false;
          const routeCommand = commands.find((candidate) => isRecord(candidate)
            && (candidate["name"] === route["command"] || candidate["className"] === route["command"]));
          if (!isRecord(routeCommand) || !isRecord(command)
            || routeCommand["name"] !== command["name"]) return false;
        }
        if (transition["permission"] !== undefined
          && route["permission"] !== transition["permission"]) return false;
        if (transition["idempotency"] !== undefined
          && route["idempotency"] !== transition["idempotency"]) return false;
        if (persistence !== undefined && route["idempotency"] !== "required") return false;
        if (route["idempotency"] === "required"
          && (route["method"] === "GET" || route["method"] === "HEAD" || route["method"] === "OPTIONS")) return false;
      }
      const job = transition["job"];
      if (job === undefined) return true;
      const details = transition["jobDetails"];
      const inventory = jobs.find((candidate) =>
        isRecord(candidate) && (candidate["name"] === job || candidate["className"] === job),
      );
      const contractFields = ["input", "inputKind", "output", "outputKind", "mode", "idempotency", "tenantScope"] as const;
      return typeof job === "string" && job.trim() !== ""
        && isRecord(details)
        && isRecord(inventory)
        && (details["name"] === job || details["className"] === job)
        && typeof details["className"] === "string" && details["className"].trim() !== ""
        && details["inputKind"] === "declared"
        && (details["mode"] === "task" || details["mode"] === "workflow")
        && details["idempotency"] === "required"
        && details["tenantScope"] === "required"
        && contractFields.every((field) => details[field] === inventory[field]);
    });
  });
}

function validJobInventory(value: unknown): value is unknown[] {
  const names = new Set<string>();
  const classes = new Set<string>();
  return Array.isArray(value) && value.every((job) => {
    if (!isRecord(job)
      || typeof job["name"] !== "string" || job["name"].trim() === ""
      || typeof job["className"] !== "string" || job["className"].trim() === ""
      || typeof job["module"] !== "string" || job["module"].trim() === "") return false;
    if (names.has(job["name"]) || classes.has(job["className"])) return false;
    names.add(job["name"]);
    classes.add(job["className"]);
    if (job["input"] !== undefined && (typeof job["input"] !== "string" || job["input"].trim() === "")) return false;
    if (job["inputKind"] !== undefined && job["inputKind"] !== "opaque" && job["inputKind"] !== "declared") return false;
    if (job["output"] !== undefined && (typeof job["output"] !== "string" || job["output"].trim() === "")) return false;
    if (job["outputKind"] !== undefined && job["outputKind"] !== "opaque" && job["outputKind"] !== "declared") return false;
    if (job["mode"] !== undefined && job["mode"] !== "task" && job["mode"] !== "workflow") return false;
    if (job["idempotency"] !== undefined && job["idempotency"] !== "required" && job["idempotency"] !== "none") return false;
    return job["tenantScope"] === undefined || job["tenantScope"] === "required" || job["tenantScope"] === "none";
  });
}

function validRpcInventory(value: unknown, commandInventory: readonly unknown[]): value is unknown[] {
  const commandKeys = new Set<string>();
  return Array.isArray(value) && value.every((rpc) => {
    if (!isRecord(rpc)
      || typeof rpc["command"] !== "string" || rpc["command"].trim() === ""
      || typeof rpc["adapter"] !== "string" || rpc["adapter"].trim() === "") return false;
    if (commandKeys.has(rpc["command"])) return false;
    const matched = commandInventory.some((candidate) => {
      if (!isRecord(candidate) || typeof candidate["name"] !== "string") return false;
      if (candidate["name"] === rpc["command"] && candidate["rpc"] === rpc["adapter"]) return true;
      if (!Array.isArray(candidate["branches"])) return false;
      return candidate["branches"].some((branch) =>
        isRecord(branch)
        && typeof branch["when"] === "string"
        && `${candidate["name"]} [${branch["when"]}]` === rpc["command"]
        && branch["adapter"] === rpc["adapter"],
      );
    });
    if (!matched) return false;
    commandKeys.add(rpc["command"]);
    return true;
  }) && commandInventory.every((command) => {
    if (!isRecord(command) || typeof command["name"] !== "string") return true;
    const primaryOk = command["rpc"] === undefined || value.some((rpc) =>
      isRecord(rpc) && rpc["command"] === command["name"] && rpc["adapter"] === command["rpc"],
    );
    if (!primaryOk) return false;
    if (!Array.isArray(command["branches"])) return true;
    return command["branches"].every((branch) =>
      !isRecord(branch)
      || typeof branch["when"] !== "string"
      || typeof branch["adapter"] !== "string"
      || value.some((rpc) =>
        isRecord(rpc)
        && rpc["command"] === `${command["name"]} [${branch["when"]}]`
        && rpc["adapter"] === branch["adapter"],
      ),
    );
  });
}

function sha256Text(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

async function sha256(path: string): Promise<string> {
  return sha256Text(await readFile(path));
}

async function readBaselineOpenApiFromGitRef(
  projectDir: string,
  outDir: string,
  gitRef: string,
): Promise<{ baselinePath: string; baselineSha256: string; document: OpenApiDocument }> {
  const ref = gitRef.trim();
  if (!ref || ref.startsWith("-") || ref.includes("\0")) {
    throw new Error("Invalid baseline git ref");
  }
  const { stdout: topLevelStdout } = await execFileAsync(
    "git",
    ["rev-parse", "--show-toplevel"],
    { cwd: projectDir, maxBuffer: 1024 * 1024 },
  );
  const gitRoot = await realpath(topLevelStdout.trim()).catch(() => resolve(topLevelStdout.trim()));
  const resolvedOutDir = await realpath(outDir).catch(async () => {
    const parent = await realpath(dirname(outDir)).catch(() => resolve(dirname(outDir)));
    return join(parent, basename(outDir));
  });
  const openApiJsonPath = join(resolvedOutDir, "openapi.json");
  const relativeJsonPath = relative(gitRoot, openApiJsonPath).replaceAll("\\", "/");
  if (!relativeJsonPath || relativeJsonPath.startsWith("..")) {
    throw new Error("Generated openapi.json lies outside the git repository");
  }
  const spec = `${ref}:${relativeJsonPath}`;
  const { stdout: rawJson } = await execFileAsync(
    "git",
    ["show", spec],
    { cwd: gitRoot, maxBuffer: 64 * 1024 * 1024 },
  );
  return {
    baselinePath: spec,
    baselineSha256: sha256Text(rawJson),
    document: parseOpenApiDocument(JSON.parse(rawJson)),
  };
}

async function loadCurrentOpenApiForRefComparison(
  projectDir: string,
  outDir: string,
  explicitCurrentPath?: string,
): Promise<{ currentPath: string; currentSha256: string; document: OpenApiDocument }> {
  if (explicitCurrentPath) {
    const currentPath = resolve(projectDir, explicitCurrentPath);
    return {
      currentPath,
      currentSha256: await sha256(currentPath),
      document: await readOpenApiJson(currentPath),
    };
  }
  const modulePath = join(outDir, "openapi.ts");
  try {
    await access(modulePath);
    const document = await loadGeneratedOpenApiDocument(modulePath);
    return {
      currentPath: modulePath,
      currentSha256: sha256Text(serializeOpenApiJson(document)),
      document,
    };
  } catch {
    const jsonPath = join(outDir, "openapi.json");
    return {
      currentPath: jsonPath,
      currentSha256: await sha256(jsonPath),
      document: await readOpenApiJson(jsonPath),
    };
  }
}

function overallStatus(findings: readonly MigrationAssessmentFinding[]): MigrationAssessmentStatus {
  return findings.reduce<MigrationAssessmentStatus>((current, finding) =>
    STATUS_PRIORITY[finding.status] > STATUS_PRIORITY[current] ? finding.status : current, "compatible");
}

/** Build a local, read-only migration report. It never requires or enables SSR. */
export async function assessMigration(options: MigrationAssessmentOptions): Promise<MigrationAssessmentResult> {
  const projectDir = resolve(options.projectDir);
  const compile = {
    ...options.compile,
    rootDir: resolve(options.compile.rootDir),
    outDir: resolve(options.compile.outDir),
  };
  const findings: MigrationAssessmentFinding[] = [];
  const expectedDependencies = await resolveMigrationDependencies(projectDir);
  const dependencyProblems = await checkMigrationDependencies(projectDir);
  if (dependencyProblems.length > 0) {
    findings.push({
      code: "migration-dependency-tuple-not-proven",
      status: "not-proven",
      message: "The installed compiler migration dependency tuple is not the exact tested tuple.",
      evidence: dependencyProblems.join("; "),
      remediation: "Install the exact tested package versions before applying a source migration.",
    });
  }

  let compiler: MigrationAssessmentResult["compiler"] = {
    upToDate: false,
    diagnostics: [],
    mismatches: [],
  };
  try {
    const checked = await checkProject(compile);
    compiler = {
      upToDate: checked.upToDate,
      diagnostics: checked.diagnostics,
      mismatches: checked.mismatches,
    };
    const errors = checked.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
    if (errors.length > 0) {
      findings.push({
        code: "compiler-governance-not-proven",
        status: "not-proven",
        message: `Compiler governance has ${errors.length} error(s).`,
        remediation: "Resolve compiler diagnostics without weakening governance, then reassess.",
      });
    }
    if (!checked.upToDate) {
      findings.push({
        code: "generated-artifact-drift",
        status: "needs-review",
        message: "Generated artifacts do not match the current source and compiler configuration.",
        evidence: checked.mismatches.join("; "),
        remediation: "Regenerate candidate artifacts in isolation and review the diff before adoption.",
      });
    }
  } catch {
    findings.push({
      code: "compiler-check-unavailable",
      status: "not-proven",
      message: "The local compiler check could not complete.",
      remediation: "Verify the project source, configuration and installed dependencies, then reassess.",
    });
  }

  const contractsManifestPath = join(compile.outDir, "contracts.manifest.json");
  let contractsManifest: MigrationAssessmentResult["artifacts"]["contractsManifest"] = {
    path: contractsManifestPath,
    present: false,
  };
  try {
    const parsed: unknown = JSON.parse(await readFile(contractsManifestPath, "utf8"));
    if (!isRecord(parsed) || parsed["version"] !== 1
      || !validJobInventory(parsed["jobs"])
      || !validCommandInventory(parsed["commands"])
      || !Array.isArray(parsed["routes"])
      || !validRpcInventory(parsed["rpc"], parsed["commands"])
      || !validFeatureInventory(parsed["features"], parsed["jobs"], parsed["commands"], parsed["routes"], parsed["rpc"])) {
      throw new Error("invalid manifest");
    }
    const commands = arrayLength(parsed["commands"]);
    const jobs = arrayLength(parsed["jobs"]);
    const routes = arrayLength(parsed["routes"]);
    const permissions = arrayLength(parsed["permissions"]);
    const features = arrayLength(parsed["features"]);
    contractsManifest = {
      path: contractsManifestPath,
      present: true,
      sha256: await sha256(contractsManifestPath),
      version: 1,
      ...(commands === undefined ? {} : { commands }),
      ...(jobs === undefined ? {} : { jobs }),
      ...(routes === undefined ? {} : { routes }),
      ...(permissions === undefined ? {} : { permissions }),
      ...(features === undefined ? {} : { features }),
    };
  } catch {
    findings.push({
      code: "contract-manifest-not-proven",
      status: "not-proven",
      message: "contracts.manifest.json is missing or invalid.",
      evidence: contractsManifestPath,
      remediation: "Generate and review the contract manifest before migration.",
    });
  }

  let openApi: MigrationAssessmentResult["artifacts"]["openApi"];
  if (options.baselineGitRef !== undefined && options.baselineOpenApiPath !== undefined) {
    findings.push({
      code: "openapi-diff-not-proven",
      status: "not-proven",
      message: "Cannot combine --baseline-ref with --baseline-openapi.",
      remediation: "Supply either --baseline-ref <git-ref> or an explicit --baseline-openapi/--current-openapi pair.",
    });
  } else if (options.baselineGitRef !== undefined) {
    try {
      const [baselineLoaded, currentLoaded] = await Promise.all([
        readBaselineOpenApiFromGitRef(projectDir, compile.outDir, options.baselineGitRef),
        loadCurrentOpenApiForRefComparison(projectDir, compile.outDir, options.currentOpenApiPath),
      ]);
      const diff = diffOpenApiDocuments(baselineLoaded.document, currentLoaded.document);
      openApi = {
        baselinePath: baselineLoaded.baselinePath,
        baselineSha256: baselineLoaded.baselineSha256,
        currentPath: currentLoaded.currentPath,
        currentSha256: currentLoaded.currentSha256,
        diff,
      };
      if (!diff.ok) {
        findings.push({
          code: "openapi-breaking-change",
          status: "breaking",
          message: `OpenAPI contains ${diff.breaking.length} breaking change(s).`,
          remediation: "Review and explicitly approve or redesign each breaking contract change.",
        });
      } else if (diff.changes.length > 0) {
        findings.push({
          code: "openapi-compatible-change-review",
          status: "needs-review",
          message: `OpenAPI contains ${diff.changes.length} non-breaking change(s) requiring release review.`,
        });
      }
    } catch {
      findings.push({
        code: "openapi-diff-not-proven",
        status: "not-proven",
        message: "The OpenAPI git baseline or current generated document could not be loaded.",
        remediation: "Ensure <outDir>/openapi.json exists at --baseline-ref and <outDir>/openapi.ts (or --current-openapi) is compiled.",
      });
    }
  } else if (options.baselineOpenApiPath && options.currentOpenApiPath) {
    const baselinePath = resolve(projectDir, options.baselineOpenApiPath);
    const currentPath = resolve(projectDir, options.currentOpenApiPath);
    try {
      const diff = diffOpenApiDocuments(
        await readOpenApiJson(baselinePath),
        await readOpenApiJson(currentPath),
      );
      openApi = {
        baselinePath,
        baselineSha256: await sha256(baselinePath),
        currentPath,
        currentSha256: await sha256(currentPath),
        diff,
      };
      if (!diff.ok) {
        findings.push({
          code: "openapi-breaking-change",
          status: "breaking",
          message: `OpenAPI contains ${diff.breaking.length} breaking change(s).`,
          remediation: "Review and explicitly approve or redesign each breaking contract change.",
        });
      } else if (diff.changes.length > 0) {
        findings.push({
          code: "openapi-compatible-change-review",
          status: "needs-review",
          message: `OpenAPI contains ${diff.changes.length} non-breaking change(s) requiring release review.`,
        });
      }
    } catch {
      findings.push({
        code: "openapi-diff-not-proven",
        status: "not-proven",
        message: "The OpenAPI baseline or current document could not be loaded.",
        remediation: "Export both OpenAPI documents as JSON and rerun the assessment.",
      });
    }
  } else {
    findings.push({
      code: "openapi-baseline-not-proven",
      status: "not-proven",
      message: "No complete OpenAPI baseline/current pair was supplied.",
      remediation: "Provide --baseline-ref <git-ref> or both --baseline-openapi and --current-openapi for compatibility evidence.",
    });
  }

  findings.push({
    code: "rendering-mode-preserved",
    status: "compatible",
    message: "SupaCloud migration does not require SSR and does not change the existing rendering topology.",
    evidence: `selected=${options.renderMode ?? "unspecified"}`,
  });

  const status = overallStatus(findings);
  return {
    version: 1,
    ok: status === "compatible" || status === "needs-review",
    status,
    readOnly: true,
    writesPerformed: false,
    rendering: {
      selected: options.renderMode ?? "unspecified",
      ssrRequired: false,
      supportedModes: ["browser", "ssr", "edge", "trusted-server"],
      guidance: "Keep the application's existing CSR, SPA, SSR or edge topology; use trusted adapters only for governed server operations.",
    },
    dependencies: {
      expected: expectedDependencies,
      problems: dependencyProblems,
    },
    compiler,
    artifacts: {
      contractsManifest,
      ...(openApi === undefined ? {} : { openApi }),
    },
    findings,
  };
}

export function formatMigrationAssessment(result: MigrationAssessmentResult): string {
  return [
    `Migration assessment: ${result.status}. Read-only; no files, databases or remote environments were changed.`,
    `Rendering: ${result.rendering.selected}; SSR required: no.`,
    ...result.findings.map((finding) =>
      `${finding.status.toUpperCase()} ${finding.code}: ${finding.message}`),
  ].join("\n");
}
