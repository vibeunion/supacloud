import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type {
  ApplicationGraph,
  AspectDeclaredBy,
  AspectPolicyConfig,
  AspectRefNode,
  DefaultAspectsConfig,
  Diagnostic,
  GovernanceProfileName,
  ModuleBoundaryPresetName,
  ModuleNode,
  ProviderNode,
  SliceHygieneOptions,
  StaticAspectJsonValue,
} from "./types";
import type { ArchitectureRule } from "./architecture-governance";
import { checkProject } from "./compile";
import { compileOptionsFromConfig, lowerControllerFabricsFromGraph, lowerModuleFabricsFromGraph, type SupaCloudConfig } from "./config";
import type { DataCatalogDocument } from "./data-catalog";
import { canonical, digest } from "./delivery-files";
import { verifySelfContainedZeroEvalBundle } from "./zero-eval-bundle";
import { inspectRouteContracts } from "./route-contracts";
import {
  inspectAotCoverage,
  type AotCoverageReport,
  type AotFallbackEntry,
  type AotPipelineReason,
  type ResponseSerializerTrustMode,
} from "./route-schema-aot";
import { featureTransitionForRoute } from "./feature";
import { resolveOperationRebacInspection, type OperationRebacInspection } from "./rebac-governance";
import { createSemanticSnapshot, type SemanticSnapshot } from "./semantic";
import { buildTrustAxiomsManifest, type TrustAxiomsManifest } from "./trust-axioms";
import { joinRoutePaths } from "./util";

export type AspectBindingBoundary = "module" | "route" | "command" | "job";

export interface AspectBindingProvenance {
  readonly name: string;
  readonly binding: "default" | "policy" | "explicit";
  readonly declaredBy: AspectDeclaredBy;
  /** Boundary whose static list originally declared this binding. */
  readonly boundary: AspectBindingBoundary;
  /** Declarative policy identifier when woven via aspectPolicies or fabrics. */
  readonly policyId?: string;
  /** Unified Metalama-style Fabric identifier when woven via fabrics or colocated module fabric. */
  readonly fabricId?: string;
  /** Parent composite aspect name when transitively woven via `requires`. */
  readonly requiredBy?: string;
  /** Compile-time static JSON arguments passed to a parameterized static aspect factory. */
  readonly factoryArgs?: readonly StaticAspectJsonValue[];
}

export interface ExecutionPlan {
  module: string;
  kind: "route" | "command" | "job";
  name: string;
  command?: string;
  /** Standard governance contract. Audit success follows the handler; custom executors may short-circuit. */
  stages: string[];
  /** Alternative stage sequences for commands with conditional execution paths. */
  stagePaths?: string[][];
  /** Static aspect bindings in effective execution order; present when at least one aspect applies. */
  aspectProvenance?: AspectBindingProvenance[];
}

export interface ContextGovernanceSkippedAspect {
  kind: "route" | "command" | "job";
  operation: string;
  aspect: string;
  reason: string;
}

export interface ContextGovernanceSummary {
  profile?: GovernanceProfileName;
  moduleBoundaryPreset?: ModuleBoundaryPresetName;
  effectiveDefaultAspects: {
    route: string[];
    command: string[];
    job: string[];
  };
  skippedAspects: ContextGovernanceSkippedAspect[];
  activeArchitectureRules: string[];
  hygiene?: {
    enabled: boolean;
    severity: "warn" | "error";
    maxFileLines: number;
    maxMethodLines: number;
  };
}

export interface ContextPackGovernanceOptions {
  profile?: GovernanceProfileName;
  moduleBoundaryPreset?: ModuleBoundaryPresetName;
  defaultAspects?: DefaultAspectsConfig;
  aspectPolicies?: readonly AspectPolicyConfig[];
  architectureRules?: readonly ArchitectureRule[];
  hygiene?: SliceHygieneOptions;
}

export interface ContextPack {
  version: 1;
  subject: string;
  modules: ModuleNode[];
  files: string[];
  externalTokens: string[];
  executionPlans: ExecutionPlan[];
  routeContracts: ReturnType<typeof inspectRouteContracts>;
  diagnostics: Diagnostic[];
  conventions: {
    singleResult: "async-await";
    eventComposition: "rxjs";
    angularHost: "@supacloud/app/angular";
    cancellation: "explicit-owner-signal";
    readTransport: "postrust-supabase-js";
    /**
     * Write paths on the one PostgreSQL database.
     * ordinaryCrud is Postrust and @supabase/supabase-js for low-risk CRUD.
     * compilerLane is the compiler-application Command boundary.
     */
    writeTransport: {
      ordinaryCrud: "postrust-supabase-js";
      compilerLane: "model-command";
      governedSql: "governed-sql";
      legacyRpc: "legacy-rpc";
    };
    writeRetry: "disabled";
    externalOutcome: "receipt-reconcile";
    databaseSource: "zmodel-append-only";
  };
  relatedModules: {
    importedBy: string[];
    imports: string[];
  };
  /** Read-only semantic identity for the full graph and selected neighborhood nodes. */
  semantic: {
    version: 1;
    hash: string;
    nodes: Array<{ id: string; kind: string; hash: string }>;
  };
  governance?: ContextGovernanceSummary;
  graphql?: ApplicationGraph["graphql"];
}

/**
 * Which application fact a doctor check observed.
 * `source` is 源码, `artifact` is 产物, and `runtime` is 运行时.
 * A check keeps its existing identity; the layer says which fact failed.
 */
export type DoctorLayer = "source" | "artifact" | "runtime";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  layer: DoctorLayer;
}

export interface DoctorResult {
  checks: DoctorCheck[];
  diagnostics: ApplicationGraph["diagnostics"];
  errors: number;
}

export interface DoctorProjectOptions {
  readonly catalog?: DataCatalogDocument;
  readonly production?: boolean;
  readonly strict?: boolean;
  readonly governance?: "starter" | "standard" | "enterprise";
  readonly aotProfile?: "compatible" | "balanced" | "aot-compatible" | "strict";
}

/** Shared text line for `supacloud-compiler doctor` and `supacloud app doctor`. */
export function formatDoctorCheck(check: DoctorCheck): string {
  return `${check.ok ? "OK" : "FAIL"} ${check.layer} ${check.name}: ${check.detail}`;
}

export function formatGraph(graph: ApplicationGraph): string {
  const lines: string[] = [];
  for (const module of graph.modules) {
    lines.push(`MODULE ${module.name}`);
    lines.push(`  file: ${module.file}:${module.line}`);
    lines.push(`  imports: ${module.imports.length > 0 ? module.imports.join(", ") : "-"}`);
    lines.push(`  providers: ${module.providers.length > 0 ? module.providers.map((p) => p.token).join(", ") : "-"}`);
    lines.push(`  controllers: ${module.controllers.length > 0 ? module.controllers.map((c) => c.className).join(", ") : "-"}`);
    lines.push(`  commands: ${module.commands.length > 0 ? module.commands.map((c) => c.name).join(", ") : "-"}`);
  }
  lines.push(`EXTERNAL TOKENS ${graph.externalTokens.length > 0 ? graph.externalTokens.join(", ") : "-"}`);
  return lines.join("\n");
}

export function explainGraph(graph: ApplicationGraph, subject: string): string {
  const module = graph.modules.find((candidate) => candidate.name === subject);
  if (module) return explainModule(graph, module);

  const provider = findProvider(graph, subject);
  if (provider) return explainProvider(graph, provider.module, provider.provider);

  if (graph.externalTokens.includes(subject)) {
    const references = graph.modules.flatMap((candidate) => [
      ...candidate.providers.filter((item) => item.deps.includes(subject)).map((item) => `${candidate.name}.${item.token}`),
      ...candidate.controllers.filter((item) => item.deps.includes(subject)).map((item) => `${candidate.name}.${item.className}`),
    ]);
    return [
      `EXTERNAL TOKEN ${subject}`,
      "  provided by: trusted delivery host/runtime",
      `  references: ${references.length > 0 ? references.join(", ") : "-"}`,
    ].join("\n");
  }

  const known = [...graph.modules.map((item) => item.name), ...graph.externalTokens].sort();
  throw new Error(`No module, provider, or external token named "${subject}". Known names: ${known.join(", ") || "(none)"}`);
}

/**
 * Extracts the smallest graph neighborhood that is useful for an agent
 * editing one feature: the subject module, its imports, and its dependents.
 */
export function createContextPack(
  graph: ApplicationGraph,
  subject: string,
  snapshot?: SemanticSnapshot,
  governanceOptions?: ContextPackGovernanceOptions,
): ContextPack {
  const subjectModule = resolveContextModule(graph, subject);

  const byName = new Map(graph.modules.map((module) => [module.name, module]));
  const selected = new Set<string>([subjectModule.name]);
  const reverseDependents = new Map<string, string[]>();
  for (const mod of graph.modules) {
    for (const imp of mod.imports) {
      const list = reverseDependents.get(imp);
      if (list) list.push(mod.name);
      else reverseDependents.set(imp, [mod.name]);
    }
  }

  // Traverse each direction independently. Switching direction at a shared
  // infrastructure module pulls unrelated sibling features into the pack.
  for (const direction of ["imports", "dependents"] as const) {
    const visited = new Set<string>([subjectModule.name]);
    const queue = [subjectModule.name];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (!current) continue;
      const module = byName.get(current);
      if (!module) continue;
      const neighbors = direction === "imports"
        ? module.imports
        : (reverseDependents.get(module.name) ?? []);
      for (const neighbor of neighbors) {
        if (!visited.has(neighbor) && byName.has(neighbor)) {
          visited.add(neighbor);
          selected.add(neighbor);
          queue.push(neighbor);
        }
      }
    }
  }

  const modules = graph.modules
    .filter((module) => selected.has(module.name))
    .map(sanitizeContextModule);
  const queryDocuments = graph.graphql?.documents.filter((file) => modules.some((module) => {
    const path = relative(dirname(module.file), file);
    return path !== ".." && !path.startsWith(`..${sep}`);
  })) ?? [];
  const graphql = graph.graphql ? {
    ...graph.graphql,
    documents: queryDocuments,
    operations: graph.graphql.operations.filter((operation) => queryDocuments.includes(operation.file)),
  } : undefined;
  const files = [...new Set(modules.flatMap((module) => [
    module.file,
    ...(module.featureSpec?.file ? [module.featureSpec.file] : []),
    ...module.providers.map((provider) => provider.file),
    ...module.controllers.map((controller) => controller.file),
    ...(graph.moduleHandlerFiles?.[module.name] ?? []),
    ...allAspects(module).flatMap((aspect) => aspect.file ? [aspect.file] : []),
  ]).concat(graphql ? [graphql.schema, ...queryDocuments] : []))].sort();
  const referencedTokens = new Set<string>();
  for (const module of modules) {
    for (const provider of module.providers) {
      for (const token of provider.deps) referencedTokens.add(token);
    }
    for (const controller of module.controllers) {
      for (const token of controller.deps) referencedTokens.add(token);
    }
  }

  const semantic = snapshot ?? createSemanticSnapshot(graph);
  const selectedModuleNames = new Set(modules.map(module => module.name));
  const skippedAspects: ContextGovernanceSkippedAspect[] = [];
  for (const mod of modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const joinedPath = `${ctrl.path}/${route.path}`.replace(/\/+/g, "/");
        const opName = `${route.method} ${joinedPath.length > 1 ? joinedPath.replace(/\/+$/, "") : joinedPath}`;
        for (const skip of route.skipAspects ?? []) {
          skippedAspects.push({ kind: "route", operation: opName, aspect: skip.name, reason: skip.reason });
        }
      }
    }
    for (const cmd of mod.commands) {
      for (const skip of cmd.skipAspects ?? []) {
        skippedAspects.push({ kind: "command", operation: cmd.name, aspect: skip.name, reason: skip.reason });
      }
    }
    for (const job of mod.jobs ?? []) {
      for (const skip of job.skipAspects ?? []) {
        skippedAspects.push({ kind: "job", operation: job.name, aspect: skip.name, reason: skip.reason });
      }
    }
  }
  const governance: ContextGovernanceSummary | undefined =
    governanceOptions !== undefined || skippedAspects.length > 0
      ? {
          ...(governanceOptions?.profile ? { profile: governanceOptions.profile } : {}),
          ...(governanceOptions?.moduleBoundaryPreset ? { moduleBoundaryPreset: governanceOptions.moduleBoundaryPreset } : {}),
          effectiveDefaultAspects: {
            route: (governanceOptions?.defaultAspects?.route ?? []).map((item) => item.name),
            command: (governanceOptions?.defaultAspects?.command ?? []).map((item) => item.name),
            job: (governanceOptions?.defaultAspects?.job ?? []).map((item) => item.name),
          },
          skippedAspects,
          activeArchitectureRules: (governanceOptions?.architectureRules ?? []).map((rule) => rule.id),
          ...(governanceOptions?.hygiene
            ? {
                hygiene: {
                  enabled: governanceOptions.hygiene.enabled ?? true,
                  severity: governanceOptions.hygiene.severity ?? "warn",
                  maxFileLines: governanceOptions.hygiene.maxFileLines ?? 400,
                  maxMethodLines: governanceOptions.hygiene.maxMethodLines ?? 100,
                },
              }
            : {}),
        }
      : undefined;
  return {
    version: 1,
    subject: subjectModule.name,
    modules,
    files,
    externalTokens: graph.externalTokens.filter((token) => referencedTokens.has(token)),
    executionPlans: createExecutionPlans({ ...graph, modules }),
    routeContracts: inspectRouteContracts({ ...graph, modules }),
    ...(graphql ? { graphql } : {}),
    diagnostics: (graph.diagnostics ?? []).filter((diagnostic) =>
      diagnostic.file === undefined || files.includes(diagnostic.file)),
    conventions: {
      singleResult: "async-await",
      eventComposition: "rxjs",
      angularHost: "@supacloud/app/angular",
      cancellation: "explicit-owner-signal",
      readTransport: "postrust-supabase-js",
      writeTransport: {
        ordinaryCrud: "postrust-supabase-js",
        compilerLane: "model-command",
        governedSql: "governed-sql",
        legacyRpc: "legacy-rpc",
      },
      writeRetry: "disabled",
      externalOutcome: "receipt-reconcile",
      databaseSource: "zmodel-append-only",
    },
    relatedModules: {
      imports: subjectModule.imports.filter((name) => selected.has(name)),
      importedBy: graph.modules
        .filter((module) => module.imports.includes(subjectModule.name))
        .map((module) => module.name)
        .sort(),
    },
    semantic: {
      version: 1,
      hash: semantic.semanticHash,
      nodes: semantic.nodes
        .filter(item => item.module === undefined || selectedModuleNames.has(item.module))
        .map(item => ({ id: item.id, kind: item.kind, hash: item.hash })),
    },
    ...(governance ? { governance } : {}),
  };
}

/** Context packs describe structure only; never expose source expressions or provider values. */
function sanitizeContextModule(module: ModuleNode): ModuleNode {
  const sanitizeAspect = (aspect: AspectRefNode): AspectRefNode => ({
    ...aspect,
    expression: "[omitted]",
  });
  return {
    ...module,
    providers: module.providers.map((provider: ProviderNode) => ({
      ...provider,
      ...(provider.useValueExpr === undefined ? {} : { useValueExpr: "[omitted]" }),
      ...(provider.useFactoryName === undefined ? {} : { useFactoryName: "[omitted]" }),
      ...(provider.functionalInjects === undefined ? {} : {
        functionalInjects: provider.functionalInjects.map((inject) => ({ ...inject, expression: "[omitted]" })),
      }),
    })),
    ...(module.aspects === undefined ? {} : { aspects: module.aspects.map(sanitizeAspect) }),
    controllers: module.controllers.map((controller) => ({
      ...controller,
      ...(controller.aspects === undefined ? {} : { aspects: controller.aspects.map(sanitizeAspect) }),
      ...(controller.functionalInjects === undefined ? {} : {
        functionalInjects: controller.functionalInjects.map((inject) => ({ ...inject, expression: "[omitted]" })),
      }),
      routes: controller.routes.map((route) => ({
        ...route,
        ...(route.aspects === undefined ? {} : { aspects: route.aspects.map(sanitizeAspect) }),
      })),
    })),
    commands: module.commands.map((command) => ({
      ...command,
      ...(command.aspects === undefined ? {} : { aspects: command.aspects.map(sanitizeAspect) }),
    })),
    ...(module.jobs === undefined ? {} : {
      jobs: module.jobs.map((job) => ({
        ...job,
        ...(job.aspects === undefined ? {} : { aspects: job.aspects.map(sanitizeAspect) }),
      })),
    }),
  };
}

function resolveContextModule(graph: ApplicationGraph, subject: string): ModuleNode {
  // Exact module names retain precedence for existing callers.
  const exact = graph.modules.find((module) => module.name === subject);
  if (exact) return exact;
  const matches = graph.modules.filter((module) =>
    module.className === subject ||
    module.providers.some((provider) => provider.token === subject || provider.useClass === subject) ||
    module.controllers.some((controller) => controller.className === subject) ||
    module.commands.some((command) => command.name === subject || command.className === subject) ||
    (module.jobs ?? []).some((job) =>
      job.name === subject || job.className === subject || job.serviceKey === subject) ||
    module.queries.some((query) => query.name === subject || query.className === subject));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`Ambiguous context target "${subject}". Select a module name: ${matches.map((module) => module.name).sort().join(", ")}`);
  }
  throw new Error(`No context target named "${subject}". Select a module name: ${graph.modules.map((module) => module.name).sort().join(", ") || "(none)"}`);
}

function allAspects(module: ModuleNode): AspectRefNode[] {
  return [
    ...(module.aspects ?? []),
    ...module.controllers.flatMap((controller) => controller.routes.flatMap((route) => route.aspects ?? [])),
    ...module.commands.flatMap((command) => command.aspects ?? []),
    ...(module.jobs ?? []).flatMap((job) => job.aspects ?? []),
  ];
}

function uniqueStages(paths: readonly (readonly string[])[]): string[] {
  return [...new Set(paths.flat())];
}

function commandStagePaths(command: ModuleNode["commands"][number], aspects: string[]): string[][] {
  const prefix = ["commandExecutor", "authorize"];
  if (command.branches?.length) {
    const branchPaths = command.branches.map((branch) => [
      ...prefix,
      `rpc:${branch.rpc}`,
      ...aspects,
      "handler",
    ]);
    if (command.branchesFallback === "command") {
      branchPaths.push([
        ...prefix,
        ...(command.idempotency === "required" ? ["idempotency"] : []),
        ...(command.transaction === "required" ? ["transaction"] : []),
        ...aspects,
        "handler",
        ...(command.audit ? ["audit"] : []),
      ]);
    }
    return branchPaths;
  }
  return [[
    ...prefix,
    ...(command.rpc ? [`rpc:${command.rpc}`] : [
      ...(command.idempotency === "required" ? ["idempotency"] : []),
      ...(command.transaction === "required" ? ["transaction"] : []),
    ]),
    ...aspects,
    "handler",
    ...(command.audit && !command.rpc ? ["audit"] : []),
  ]];
}

function planStages(paths: string[][], branches: boolean): Pick<ExecutionPlan, "stages" | "stagePaths"> {
  const stages = uniqueStages(paths);
  // Keep the historical abstract branch stage for consumers that display it,
  // while adding the concrete RPC stages emitted by the runtime observer.
  if (branches && !stages.includes("rpc:selected-branch")) stages.splice(2, 0, "rpc:selected-branch");
  return paths.length > 1 ? { stages, stagePaths: paths } : { stages };
}

/** Static plan, not runtime discovery; custom executors remain explicit boundaries. */
export function createExecutionPlans(graph: ApplicationGraph): ExecutionPlan[] {
  const aspects = (boundary: string, refs: AspectRefNode[] = []) =>
    refs.map((ref, index) => `${boundary}.aspect[${index}]:${ref.name}`);
  const withProvenance = (items: AspectBindingProvenance[]) => (items.length > 0 ? { aspectProvenance: items } : {});
  return graph.modules.flatMap((module): ExecutionPlan[] => [
    ...module.controllers.flatMap((controller) => controller.routes.map((route): ExecutionPlan => {
      const featureTransition = featureTransitionForRoute(module, controller, route);
      const commandRef = route.command ?? featureTransition?.command;
      const command = module.commands.find((item) =>
        item.className === commandRef || item.name === commandRef);
      // Feature commands execute inside the handler; only a route binding wraps it.
      const boundCommand = route.command === undefined ? undefined : command;
      const path = `${controller.path}/${route.path}`.replace(/\/+/g, "/");
      const routeAspects = [
        ...aspects(`module:${module.name}`, module.aspects),
        ...aspects("route", route.aspects),
        ...aspects("command", boundCommand?.aspects),
      ];
      const aspectProvenance = [
        ...collectAspectProvenance("module", module.aspects),
        ...collectAspectProvenance("route", route.aspects),
        ...collectAspectProvenance("command", boundCommand?.aspects),
      ];
      const stagePaths = boundCommand === undefined ? undefined : commandStagePaths(boundCommand, routeAspects);
      const plannedStages = stagePaths === undefined
        ? { stages: [...routeAspects, "handler"] }
        : planStages(stagePaths, Boolean(boundCommand?.branches?.length));
      return {
        module: module.name,
        kind: "route",
        name: `${route.method} ${path.length > 1 ? path.replace(/\/+$/, "") : path}`,
        ...(command ? { command: command.name } : {}),
        ...plannedStages,
        ...withProvenance(aspectProvenance),
      };
    })),
    ...module.commands.map((command): ExecutionPlan => {
      const stagePaths = commandStagePaths(command, [
        ...aspects(`module:${module.name}`, module.aspects),
        ...aspects("command", command.aspects),
      ]);
      return {
        module: module.name, kind: "command", name: command.name, command: command.name,
        ...planStages(stagePaths, Boolean(command.branches?.length)),
        ...withProvenance([
          ...collectAspectProvenance("module", module.aspects),
          ...collectAspectProvenance("command", command.aspects),
        ]),
      };
    }),
    ...(module.jobs ?? []).map((job): ExecutionPlan => ({
      module: module.name,
      kind: "job",
      name: job.name,
      stages: [...aspects(`module:${module.name}`, module.aspects), ...aspects("job", job.aspects), "jobExecutor", "handler"],
      ...withProvenance([
        ...collectAspectProvenance("module", module.aspects),
        ...collectAspectProvenance("job", job.aspects),
      ]),
    })),
  ]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkDeliveryZeroEvalArtifact(outDir: string): DoctorCheck | null {
  const manifestPath = join(outDir, "delivery", "delivery.manifest.json");
  if (!existsSync(manifestPath)) return null;
  const deliveryRoot = join(outDir, "delivery");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!isPlainObject(parsed) || !Array.isArray(parsed["objects"])) {
      return {
        name: "delivery-zero-eval",
        ok: false,
        detail: "delivery.manifest.json is malformed or missing objects array",
        layer: "artifact",
      };
    }
    let verifiedObjects = 0;
    let verifiedBundles = 0;
    for (const rawObject of parsed["objects"]) {
      if (
        !isPlainObject(rawObject)
        || typeof rawObject["objectId"] !== "string"
        || !/^[a-f0-9]{64}$/u.test(rawObject["objectId"])
        || typeof rawObject["name"] !== "string"
        || !Array.isArray(rawObject["files"])
      ) {
        return {
          name: "delivery-zero-eval",
          ok: false,
          detail: "delivery.manifest.json contains an invalid delivery object entry",
          layer: "artifact",
        };
      }
      const objectDir = join(deliveryRoot, "objects", rawObject["objectId"]);
      for (const rawFile of rawObject["files"]) {
        if (
          !isPlainObject(rawFile)
          || typeof rawFile["path"] !== "string"
          || typeof rawFile["sha256"] !== "string"
          || !/^[a-f0-9]{64}$/u.test(rawFile["sha256"])
        ) {
          return {
            name: "delivery-zero-eval",
            ok: false,
            detail: `delivery object "${rawObject["name"]}" contains an invalid file entry`,
            layer: "artifact",
          };
        }
        const relPath = rawFile["path"];
        if (relPath.startsWith("/") || relPath.includes("..")) {
          return {
            name: "delivery-zero-eval",
            ok: false,
            detail: `delivery object "${rawObject["name"]}" contains an unsafe file path "${relPath}"`,
            layer: "artifact",
          };
        }
        const filePath = join(objectDir, relPath);
        if (!existsSync(filePath)) {
          return {
            name: "delivery-zero-eval",
            ok: false,
            detail: `delivery object "${rawObject["name"]}" is missing "${relPath}"`,
            layer: "artifact",
          };
        }
        const bytes = readFileSync(filePath);
        const actualSha256 = digest(bytes);
        if (actualSha256 !== rawFile["sha256"]) {
          return {
            name: "delivery-zero-eval",
            ok: false,
            detail: `delivery object "${rawObject["name"]}" digest mismatch for "${relPath}"`,
            layer: "artifact",
          };
        }
        if (relPath === "bundle/index.js" || relPath === "bundle/index.aot.ts") {
          verifySelfContainedZeroEvalBundle(decoder.decode(bytes), {
            label: `doctor:${rawObject["name"]}:${relPath}`,
          });
          verifiedBundles += 1;
        }
      }
      verifiedObjects += 1;
    }
    return {
      name: "delivery-zero-eval",
      ok: true,
      detail: `verified ${verifiedObjects} delivery object(s) and ${verifiedBundles} zero-eval bundle(s)`,
      layer: "artifact",
    };
  } catch (error) {
    return {
      name: "delivery-zero-eval",
      ok: false,
      detail: error instanceof Error ? error.message : "delivery bundle verification failed",
      layer: "artifact",
    };
  }
}

export function doctorProject(
  rootDir: string,
  outDir: string,
  graph: ApplicationGraph,
  upToDate: boolean,
  diagnostics: Diagnostic[] = [],
  options?: DoctorProjectOptions,
): DoctorResult {
  const checks: DoctorCheck[] = [
    {
      name: "project-root",
      ok: existsSync(rootDir),
      detail: existsSync(rootDir) ? rootDir : `missing: ${rootDir}`,
      layer: "source",
    },
    {
      name: "tsconfig",
      ok: existsSync(join(rootDir, "tsconfig.json")),
      detail: existsSync(join(rootDir, "tsconfig.json")) ? "tsconfig.json found" : "tsconfig.json missing",
      layer: "source",
    },
    {
      name: "modules",
      ok: graph.modules.length > 0,
      detail: `${graph.modules.length} module(s) discovered`,
      layer: "source",
    },
    {
      name: "generated-artifacts",
      ok: upToDate,
      detail: upToDate ? "application.ts and app.manifest.json are up to date" : "generated artifacts are missing or stale",
      layer: "artifact",
    },
  ];
  const trustAxiomsPath = join(outDir, "trust-axioms.manifest.json");
  if (existsSync(trustAxiomsPath)) {
    let trustOk = false;
    let trustDetail = "trust-axioms.manifest.json is invalid or stale";
    try {
      const onDisk = JSON.parse(readFileSync(trustAxiomsPath, "utf8")) as { digest?: unknown };
      const expected = buildTrustAxiomsManifest(graph, options?.catalog ? { catalog: options.catalog } : {});
      trustOk = typeof onDisk.digest === "string" && onDisk.digest === expected.digest;
      trustDetail = trustOk
        ? `trust-axioms.manifest.json verified (digest=${expected.digest.slice(0, 12)}, auto=${expected.summary.autoPromotedRouteCount}, manual=${expected.summary.manualAxiomCount})`
        : `trust-axioms.manifest.json digest mismatch (disk=${String(onDisk.digest ?? "missing").slice(0, 12)}, expected=${expected.digest.slice(0, 12)})`;
    } catch {
      trustOk = false;
    }
    checks.push({
      name: "trust-axioms-manifest",
      ok: trustOk,
      detail: trustDetail,
      layer: "artifact",
    });
  }
  const allDiagnostics = [...(graph.diagnostics ?? []), ...diagnostics];
  if (options?.production === true) {
    const errorCount = allDiagnostics.filter((diagnostic) => diagnostic.severity === "error").length;
    const warningCount = allDiagnostics.filter((diagnostic) => diagnostic.severity !== "error").length;
    const strictOk = options.strict !== false && allDiagnostics.length === 0;
    checks.push({
      name: "strict-diagnostics",
      ok: strictOk,
      detail: strictOk
        ? `strict mode active with 0 errors and 0 warnings${options.aotProfile ? ` (aotProfile=${options.aotProfile})` : ""}`
        : `strict=${String(options.strict !== false)}, errors=${errorCount}, warnings=${warningCount}`,
      layer: "source",
    });

    const tier = options.governance ?? "standard";
    const tierOk = tier !== "starter";
    checks.push({
      name: "governance-tier",
      ok: tierOk,
      detail: tierOk
        ? `governance tier "${tier}" meets production baseline`
        : 'governance tier "starter" is not allowed for production readiness',
      layer: "source",
    });

    const colonPermission = /^[a-z][a-z0-9_-]*:[a-z][a-z0-9_:*-]*$/u;
    const nonCompliantCommands: string[] = [];
    let totalCommands = 0;
    for (const mod of graph.modules) {
      for (const cmd of mod.commands) {
        totalCommands += 1;
        const missing: string[] = [];
        if (!colonPermission.test(cmd.permission ?? "")) missing.push("permission");
        if (!(cmd.transaction === "required" || cmd.transaction === "none" || Boolean(cmd.rpc))) missing.push("transaction");
        if (!(cmd.idempotency === "required" || cmd.idempotency === "none")) missing.push("idempotency");
        const hasBranchAudits = Array.isArray(cmd.branches) && cmd.branches.length > 0 && cmd.branches.every((branch) => Boolean(branch.audit));
        if (!(Boolean(cmd.audit) || Boolean(cmd.rpc) || hasBranchAudits)) missing.push("audit");
        if (missing.length > 0) nonCompliantCommands.push(`${mod.name}:${cmd.name} (${missing.join(",")})`);
      }
    }
    checks.push({
      name: "command-governance-contracts",
      ok: nonCompliantCommands.length === 0,
      detail: nonCompliantCommands.length === 0
        ? `${totalCommands} command(s) satisfy colon permission, transaction, idempotency, and audit contracts`
        : `non-compliant command(s): ${nonCompliantCommands.join("; ")}`,
      layer: "source",
    });

    const untypedRoutes: string[] = [];
    let totalRoutes = 0;
    for (const mod of graph.modules) {
      for (const controller of mod.controllers) {
        for (const route of controller.routes) {
          totalRoutes += 1;
          const hasResponseContract =
            Boolean(route.responses && Object.keys(route.responses).length > 0)
            || Boolean(route.sse)
            || Boolean(route.ndjson)
            || route.nativeResponse === true;
          if (!hasResponseContract) {
            untypedRoutes.push(`${route.method} ${joinRoutePaths(controller.path, route.path)}`);
          }
        }
      }
    }
    checks.push({
      name: "route-response-contracts",
      ok: untypedRoutes.length === 0,
      detail: untypedRoutes.length === 0
        ? `${totalRoutes} route(s) declare explicit response contracts`
        : `untyped route(s): ${untypedRoutes.join("; ")}`,
      layer: "source",
    });

    const deliveryCheck = checkDeliveryZeroEvalArtifact(outDir);
    if (deliveryCheck) checks.push(deliveryCheck);
  }
  return {
    checks,
    diagnostics: allDiagnostics,
    errors: allDiagnostics.filter((diagnostic) => diagnostic.severity === "error").length + checks.filter((check) => !check.ok).length,
  };
}

function explainModule(graph: ApplicationGraph, module: ModuleNode): string {
  const dependents = graph.modules.filter((candidate) => candidate.imports.includes(module.name)).map((candidate) => candidate.name);
  return [
    `MODULE ${module.name}`,
    `  file: ${module.file}:${module.line}`,
    `  imports: ${module.imports.length > 0 ? module.imports.join(", ") : "-"}`,
    `  imported by: ${dependents.length > 0 ? dependents.join(", ") : "-"}`,
    `  providers: ${module.providers.length > 0 ? module.providers.map((provider) => provider.token).join(", ") : "-"}`,
    `  controllers: ${module.controllers.length > 0 ? module.controllers.map((controller) => controller.className).join(", ") : "-"}`,
    `  commands: ${module.commands.length > 0 ? module.commands.map((command) => command.name).join(", ") : "-"}`,
    ...createExecutionPlans({ ...graph, modules: [module] })
      .map((plan) => `  execution ${plan.name}: ${plan.stages.join(" -> ")}`),
  ].join("\n");
}

function explainProvider(graph: ApplicationGraph, module: ModuleNode, provider: ProviderNode): string {
  const dependents = graph.modules.flatMap((candidate) => [
    ...candidate.providers.filter((item) => item.deps.includes(provider.token)).map((item) => `${candidate.name}.${item.token}`),
    ...candidate.controllers.filter((item) => item.deps.includes(provider.token)).map((item) => `${candidate.name}.${item.className}`),
  ]);
  return [
    `PROVIDER ${provider.token}`,
    `  module: ${module.name}`,
    `  file: ${provider.file}:${provider.line}`,
    `  kind: ${provider.kind}`,
    `  scope: ${provider.scope}`,
    `  exported: ${provider.exported ? "yes" : "no"}`,
    `  deps: ${provider.deps.length > 0 ? provider.deps.join(", ") : "-"}`,
    `  depended on by: ${dependents.length > 0 ? dependents.join(", ") : "-"}`,
  ].join("\n");
}

function findProvider(graph: ApplicationGraph, subject: string): { module: ModuleNode; provider: ProviderNode } | undefined {
  for (const module of graph.modules) {
    const provider = module.providers.find((candidate) => candidate.token === subject || candidate.useClass === subject || candidate.useFactoryName === subject);
    if (provider) return { module, provider };
  }
  return undefined;
}

/**
 * Exports the application module architecture as a Mermaid graph diagram.
 */
export function exportGraphMermaid(graph: ApplicationGraph): string {
  const lines: string[] = ["graph TD"];
  for (const mod of graph.modules) {
    const safeId = mod.name.replace(/[^a-zA-Z0-9_]/g, "_");
    lines.push(`  ${safeId}["${mod.className ?? mod.name}"]`);
    for (const imp of mod.imports) {
      const safeImp = imp.replace(/[^a-zA-Z0-9_]/g, "_");
      lines.push(`  ${safeId} --> ${safeImp}`);
    }
  }
  return lines.join("\n");
}

/**
 * Exports the application module architecture as a Graphviz DOT script.
 */
export function exportGraphDot(graph: ApplicationGraph): string {
  const lines: string[] = [
    'digraph ApplicationGraph {',
    '  rankdir=LR;',
    '  node [shape=box, fontname="Helvetica"];',
  ];
  for (const mod of graph.modules) {
    lines.push(`  "${mod.name}" [label="${mod.className ?? mod.name}"];`);
    for (const imp of mod.imports) {
      lines.push(`  "${mod.name}" -> "${imp}";`);
    }
  }
  lines.push("}");
  return lines.join("\n");
}

export interface AspectOperationInspection {
  readonly module: string;
  readonly kind: "route" | "command" | "job";
  readonly operation: string;
  readonly defaultAspects: readonly string[];
  readonly policyAspects?: readonly string[];
  readonly explicitAspects: readonly string[];
  readonly effectiveStages: readonly string[];
  readonly skippedAspects: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  /** Static aspect bindings in effective execution order. */
  readonly aspectProvenance?: readonly AspectBindingProvenance[];
  /** Effective ReBAC contract metadata resolved from aspects, decorators, or bound commands. */
  readonly rebac?: OperationRebacInspection;
}

export interface AspectInspectionReport {
  readonly profile?: GovernanceProfileName;
  readonly defaultAspects: {
    readonly route: ReadonlyArray<{ readonly name: string; readonly from: string }>;
    readonly command: ReadonlyArray<{ readonly name: string; readonly from: string }>;
    readonly job: ReadonlyArray<{ readonly name: string; readonly from: string }>;
  };
  readonly aspectPolicies?: ReadonlyArray<{
    readonly id: string;
    readonly target: "route" | "command" | "job";
    readonly aspect: { readonly name: string; readonly from: string };
  }>;
  readonly operations: readonly AspectOperationInspection[];
  readonly totalSkippedCount: number;
}

function collectAspectProvenance(
  boundary: AspectBindingBoundary,
  refs: readonly AspectRefNode[] | undefined,
  defaultNames?: ReadonlySet<string>,
): AspectBindingProvenance[] {
  return (refs ?? []).map((ref) => {
    // Compatibility for hand-built graphs/tests created before provenance was recorded.
    const inferredDefault = defaultNames?.has(ref.name) ?? false;
    const binding = ref.binding ?? (inferredDefault ? "default" : "explicit");
    const declaredBy = ref.declaredBy ?? (
      binding === "default"
        ? "defaultAspects"
        : binding === "policy"
          ? "aspectPolicies"
          : boundary
    );
    return {
      name: ref.name,
      binding,
      declaredBy,
      boundary,
      ...(ref.policyId !== undefined ? { policyId: ref.policyId } : {}),
      ...(ref.fabricId !== undefined ? { fabricId: ref.fabricId } : {}),
      ...(ref.requiredBy !== undefined ? { requiredBy: ref.requiredBy } : {}),
      ...(ref.factoryArgs !== undefined ? { factoryArgs: ref.factoryArgs } : {}),
    };
  });
}

/**
 * Summarizes compile-time aspect onion order (`defaultAspects` -> explicit aspects -> handler)
 * and audited `skipAspects` exemptions across routes, commands, and jobs.
 */
export function inspectApplicationAspects(
  graph: ApplicationGraph,
  governanceOptions?: ContextPackGovernanceOptions,
  filterTarget?: string,
): AspectInspectionReport {
  const filter = filterTarget?.trim().toLowerCase();
  const plans = createExecutionPlans(graph);
  const planByKey = new Map<string, ExecutionPlan>();
  for (const plan of plans) {
    planByKey.set(`${plan.kind}:${plan.module}:${plan.name}`, plan);
  }

  const routeDefaults = (governanceOptions?.defaultAspects?.route ?? []).map((item) => ({ name: item.name, from: item.from }));
  const commandDefaults = (governanceOptions?.defaultAspects?.command ?? []).map((item) => ({ name: item.name, from: item.from }));
  const jobDefaults = (governanceOptions?.defaultAspects?.job ?? []).map((item) => ({ name: item.name, from: item.from }));

  const defaultRouteSet = new Set(routeDefaults.map((item) => item.name));
  const defaultCommandSet = new Set(commandDefaults.map((item) => item.name));
  const defaultJobSet = new Set(jobDefaults.map((item) => item.name));

  const matchesFilter = (moduleName: string, operationName: string): boolean => {
    if (!filter) return true;
    return moduleName.toLowerCase() === filter
      || moduleName.toLowerCase().includes(filter)
      || operationName.toLowerCase().includes(filter);
  };

  const operations: AspectOperationInspection[] = [];
  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const joinedPath = `${ctrl.path}/${route.path}`.replace(/\/+/g, "/");
        const opName = `${route.method} ${joinedPath.length > 1 ? joinedPath.replace(/\/+$/, "") : joinedPath}`;
        if (!matchesFilter(mod.name, opName)) continue;
        const plan = planByKey.get(`route:${mod.name}:${opName}`);
        const featureTransition = featureTransitionForRoute(mod, ctrl, route);
        const commandRef = route.command ?? featureTransition?.command;
        const command = mod.commands.find((item) =>
          item.className === commandRef || item.name === commandRef);
        const boundCommand = route.command === undefined ? undefined : command;
        const provenance = [
          ...collectAspectProvenance("module", mod.aspects),
          ...collectAspectProvenance("route", route.aspects, defaultRouteSet),
          ...collectAspectProvenance("command", boundCommand?.aspects, defaultCommandSet),
        ];
        const rebac = resolveOperationRebacInspection({
          kind: "route",
          module: mod,
          controller: ctrl,
          route,
        });
        operations.push({
          module: mod.name,
          kind: "route",
          operation: opName,
          defaultAspects: provenance.filter((item) => item.binding === "default").map((item) => item.name),
          policyAspects: provenance.filter((item) => item.binding === "policy").map((item) => item.name),
          explicitAspects: provenance.filter((item) => item.binding === "explicit").map((item) => item.name),
          effectiveStages: plan?.stages ?? ["handler"],
          skippedAspects: (route.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
          ...(provenance.length > 0 ? { aspectProvenance: provenance } : {}),
          ...(rebac !== undefined ? { rebac } : {}),
        });
      }
    }
    for (const cmd of mod.commands) {
      if (!matchesFilter(mod.name, cmd.name) && !(cmd.className.toLowerCase().includes(filter ?? ""))) continue;
      const plan = planByKey.get(`command:${mod.name}:${cmd.name}`);
      const provenance = [
        ...collectAspectProvenance("module", mod.aspects),
        ...collectAspectProvenance("command", cmd.aspects, defaultCommandSet),
      ];
      const rebac = resolveOperationRebacInspection({
        kind: "command",
        module: mod,
        command: cmd,
      });
      operations.push({
        module: mod.name,
        kind: "command",
        operation: cmd.name,
        defaultAspects: provenance.filter((item) => item.binding === "default").map((item) => item.name),
        policyAspects: provenance.filter((item) => item.binding === "policy").map((item) => item.name),
        explicitAspects: provenance.filter((item) => item.binding === "explicit").map((item) => item.name),
        effectiveStages: plan?.stages ?? ["handler"],
        skippedAspects: (cmd.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
        ...(provenance.length > 0 ? { aspectProvenance: provenance } : {}),
        ...(rebac !== undefined ? { rebac } : {}),
      });
    }
    for (const job of mod.jobs ?? []) {
      if (!matchesFilter(mod.name, job.name) && !(job.className.toLowerCase().includes(filter ?? ""))) continue;
      const plan = planByKey.get(`job:${mod.name}:${job.name}`);
      const provenance = [
        ...collectAspectProvenance("module", mod.aspects),
        ...collectAspectProvenance("job", job.aspects, defaultJobSet),
      ];
      const rebac = resolveOperationRebacInspection({
        kind: "job",
        module: mod,
        job,
      });
      operations.push({
        module: mod.name,
        kind: "job",
        operation: job.name,
        defaultAspects: provenance.filter((item) => item.binding === "default").map((item) => item.name),
        policyAspects: provenance.filter((item) => item.binding === "policy").map((item) => item.name),
        explicitAspects: provenance.filter((item) => item.binding === "explicit").map((item) => item.name),
        effectiveStages: plan?.stages ?? ["handler"],
        skippedAspects: (job.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
        ...(provenance.length > 0 ? { aspectProvenance: provenance } : {}),
        ...(rebac !== undefined ? { rebac } : {}),
      });
    }
  }

  const hasModuleFabricWeave = graph.modules.some((m) => (m.fabric?.weave?.length ?? 0) > 0);
  const hasControllerFabricWeave = graph.modules.some((m) => m.controllers.some((c) => (c.fabric?.weave?.length ?? 0) > 0));
  const policySummaries = governanceOptions?.aspectPolicies !== undefined || hasModuleFabricWeave || hasControllerFabricWeave
    ? (() => {
        const base = governanceOptions?.aspectPolicies ?? [];
        const seen = new Set(base.map((p) => p.id));
        const loweredMod = hasModuleFabricWeave ? lowerModuleFabricsFromGraph(graph).aspectPolicies : [];
        const loweredCtrl = hasControllerFabricWeave ? lowerControllerFabricsFromGraph(graph).aspectPolicies : [];
        const merged = [...base];
        for (const p of [...loweredMod, ...loweredCtrl]) {
          if (!seen.has(p.id)) {
            seen.add(p.id);
            merged.push(p);
          }
        }
        return merged.map((p) => ({
          id: p.id,
          target: p.target,
          aspect: { name: p.aspect.name, from: p.aspect.from },
        }));
      })()
    : undefined;

  return {
    ...(governanceOptions?.profile ? { profile: governanceOptions.profile } : {}),
    defaultAspects: {
      route: routeDefaults,
      command: commandDefaults,
      job: jobDefaults,
    },
    ...(policySummaries === undefined ? {} : { aspectPolicies: policySummaries }),
    operations,
    totalSkippedCount: operations.reduce((sum, op) => sum + op.skippedAspects.length, 0),
  };
}

function formatAspectProvenanceItem(item: AspectBindingProvenance): string {
  const argsPart = item.factoryArgs !== undefined
    ? `(${item.factoryArgs.map((a) => canonical(a)).join(", ")})`
    : "";
  const baseOrigin = item.fabricId
    ? `${item.binding}/${item.declaredBy}:${item.fabricId}${item.policyId ? `(${item.policyId})` : ""}`
    : item.policyId
      ? `${item.binding}/${item.declaredBy}:${item.policyId}`
      : `${item.binding}/${item.declaredBy}`;
  const origin = item.requiredBy ? `${baseOrigin} <- ${item.requiredBy}` : baseOrigin;
  return `${item.name}${argsPart} [${origin}]`;
}

/** Formats `AspectInspectionReport` as human-readable onion layers and skip audit text. */
export function formatAspectInspectionText(report: AspectInspectionReport): string {
  const lines: string[] = [
    `AOP Execution & Governance Inspection (profile=${report.profile ?? "default"})`,
    `  defaultAspects.route: ${report.defaultAspects.route.map((a) => `${a.name} (${a.from})`).join(", ") || "(none)"}`,
    `  defaultAspects.command: ${report.defaultAspects.command.map((a) => `${a.name} (${a.from})`).join(", ") || "(none)"}`,
    `  defaultAspects.job: ${report.defaultAspects.job.map((a) => `${a.name} (${a.from})`).join(", ") || "(none)"}`,
    ...(report.aspectPolicies === undefined
      ? []
      : [`  aspectPolicies: ${report.aspectPolicies.map((p) => `${p.id} [${p.target}] -> ${p.aspect.name} (${p.aspect.from})`).join(", ") || "(none)"}`]),
    `  operations (${report.operations.length}):`,
  ];
  for (const op of report.operations) {
    lines.push(`  - [${op.module}] ${op.kind} ${op.operation}`);
    lines.push(`      onion: ${op.effectiveStages.join(" -> ")}`);
    if (op.aspectProvenance && op.aspectProvenance.length > 0) {
      lines.push(`      bindings: ${op.aspectProvenance.map(formatAspectProvenanceItem).join(" -> ")}`);
    }
    if (op.rebac) {
      lines.push(`      rebac: domain=${op.rebac.domainType ?? "(unset)"} permission=${op.rebac.permission} param=${op.rebac.resourceParam} via=${op.rebac.enforcement}`);
    }
    if (op.skippedAspects.length > 0) {
      lines.push(`      skipped: ${op.skippedAspects.map((s) => `${s.name} (reason: ${s.reason})`).join("; ")}`);
    }
  }
  return lines.join("\n");
}

/** Formats a PR-ready Markdown governance scorecard for CI and agent handoffs. */
export function formatGovernancePrSummaryMarkdown(input: {
  readonly ok: boolean;
  readonly profile?: GovernanceProfileName;
  readonly changedFiles?: readonly string[];
  readonly affectedModules?: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly ratchetOk: boolean;
  readonly ratchetSkipped?: boolean;
  readonly aspectReport?: AspectInspectionReport;
  readonly aotCoverage?: AotCoverageReport;
  readonly trustAxioms?: TrustAxiomsManifest;
}): string {
  const errors = input.diagnostics.filter((d) => d.severity === "error");
  const warnings = input.diagnostics.filter((d) => d.severity === "warn");
  const lines: string[] = [
    `## SupaCloud Governance Scorecard (${input.ok ? "PASS" : "FAIL"})`,
    "",
    `- **Governance Profile**: \`${input.profile ?? "standard"}\``,
    `- **Git Governance Ratchet**: \`${input.ratchetSkipped ? "skipped (non-git workspace)" : input.ratchetOk ? "pass" : "FAIL"}\``,
    `- **Diagnostics**: ${errors.length} error(s), ${warnings.length} warning(s)`,
    `- **Changed Files**: ${input.changedFiles && input.changedFiles.length > 0 ? input.changedFiles.map((f) => `\`${f}\``).join(", ") : "(none)"}`,
    `- **Affected Modules**: ${input.affectedModules && input.affectedModules.length > 0 ? input.affectedModules.map((m) => `\`${m}\``).join(", ") : "(none)"}`,
  ];

  if (input.aotCoverage || input.trustAxioms) {
    const cov = input.aotCoverage;
    const ax = input.trustAxioms;
    const parts: string[] = [];
    if (cov) {
      parts.push(`static=${cov.summary.fullyStaticRoutes}/${cov.summary.totalRoutes} route(s)`);
      parts.push(`direct=${cov.summary.directFastRoutes}`);
    }
    if (ax) {
      parts.push(`catalog-auto-trusted=${ax.summary.autoPromotedRouteCount} selector(s) (${ax.summary.autoPromotedFieldCount} path proofs)`);
      parts.push(`manual-axioms=${ax.summary.manualAxiomCount}`);
      parts.push(`fallbacks=${ax.summary.aotFallbackCount}`);
    } else if (cov) {
      parts.push(`auto-promoted=${cov.summary.autoPromotedRoutes ?? 0}`);
      parts.push(`manual-trusted=${cov.summary.manualTrustedRoutes ?? 0}`);
      parts.push(`fallbacks=${cov.summary.fallbackRoutes}`);
    }
    lines.push(`- **Static AOT & Streaming Trust**: ${parts.join(", ")}`);
    if (ax && ax.manualTrustedRoutes.length > 0) {
      lines.push("", "| Module | Route | Manual Contract Axiom | Evidence |", "| --- | --- | --- | --- |");
      for (const m of ax.manualTrustedRoutes) {
        lines.push(`| \`${m.module}\` | \`${m.method} ${m.path}\` | \`${m.contractResponse}\` | ${m.evidence ? `\`${m.evidence}\`` : "(none)"} |`);
      }
    }
    if (ax && ax.aotFallbacks.length > 0) {
      lines.push("", "| Owner | Boundary | Schema | Fallback Reason |", "| --- | --- | --- | --- |");
      for (const fb of ax.aotFallbacks) {
        lines.push(`| \`${fb.owner}\` | \`${fb.boundary}\` | \`${fb.schemaSymbol}\` | \`${fb.reason}\` |`);
      }
    }
  }

  if (input.aspectReport) {
    const ar = input.aspectReport;
    const coveredOps = ar.operations.filter((op) => op.effectiveStages.some((s) => s.includes(".aspect["))).length;
    lines.push(
      `- **Static AOP Coverage**: ${coveredOps}/${ar.operations.length} operation(s)`,
      `- **Default Aspects**: route=[${ar.defaultAspects.route.map((a) => `\`${a.name}\``).join(", ") || "none"}], command=[${ar.defaultAspects.command.map((a) => `\`${a.name}\``).join(", ") || "none"}], job=[${ar.defaultAspects.job.map((a) => `\`${a.name}\``).join(", ") || "none"}]`,
      `- **Audited Aspect Skips**: ${ar.totalSkippedCount}`,
    );
    const skippedOps = ar.operations.filter((op) => op.skippedAspects.length > 0);
    if (skippedOps.length > 0) {
      lines.push("", "| Module | Kind | Operation | Skipped Aspect | Reason |", "| --- | --- | --- | --- | --- |");
      for (const op of skippedOps) {
        for (const s of op.skippedAspects) {
          lines.push(`| \`${op.module}\` | ${op.kind} | \`${op.operation}\` | \`${s.name}\` | ${s.reason} |`);
        }
      }
    }
  }

  const boundaryCount = input.diagnostics.filter((d) =>
    [
      "SC4204", "SC4205", "SC4206", "SC4207", "SC4208", "SC4209",
      "SC4214", "SC4215", "SC4216", "SC4217", "SC4039",
      "SC4053", "SC4054",
      "SC4240", "SC4241", "SC4242", "SC4243", "SC4244", "SC4245",
      "SC4246", "SC4247", "SC4248", "SC4249", "SC4250", "SC4251", "SC4252", "SC4253", "SC4254",
      "SC6014", "SC6015",
    ].includes(d.errorCode ?? ""),
  ).length;
  const hygieneCount = input.diagnostics.filter((d) =>
    ["SC4220", "SC4221", "SC4222", "SC4051", "SC4052"].includes(d.errorCode ?? ""),
  ).length;
  const ratchetCount = input.diagnostics.filter((d) =>
    ["SC4230", "SC4231", "SC4232", "SC4233", "SC4234", "SC4235", "SC4236"].includes(d.errorCode ?? ""),
  ).length;
  const autofixableCount = input.diagnostics.filter((d) => Boolean(d.fix)).length;
  lines.push(
    `- **Anti-Spaghetti Breakdown**: boundary/mutation=${boundaryCount}, hygiene=${hygieneCount}, ratchet=${ratchetCount}, autofixable=${autofixableCount}${autofixableCount > 0 ? " (run `supacloud app heal --write`)" : ""}`,
  );

  if (errors.length > 0 || warnings.length > 0) {
    lines.push("", "| Severity | Code | File | Message |", "| --- | --- | --- | --- |");
    for (const d of [...errors, ...warnings].slice(0, 20)) {
      lines.push(`| ${d.severity} | \`${d.errorCode ?? d.code}\` | ${d.file ? `\`${d.file}\`` : "-"} | ${d.message.replaceAll("|", "\\|")} |`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export interface GovernanceUpgradeAssessment {
  readonly currentGovernance: GovernanceProfileName;
  readonly targetGovernance: GovernanceProfileName;
  readonly ready: boolean;
  readonly isDowngrade: boolean;
  readonly blockers: readonly Diagnostic[];
  readonly warnings: readonly Diagnostic[];
  readonly autofixableBlockerCount: number;
  readonly compactSliceTargets: readonly string[];
  readonly nextSteps: readonly string[];
}

const GOVERNANCE_TIER_RANK: Readonly<Record<GovernanceProfileName, number>> = {
  starter: 1,
  standard: 2,
  enterprise: 3,
};

async function findCompactSliceTargets(rootDir: string): Promise<string[]> {
  const featuresDir = join(rootDir, "features");
  if (!existsSync(featuresDir)) return [];
  const entries = await readdir(featuresDir, { withFileTypes: true }).catch(() => []);
  const targets: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const subFiles = await readdir(join(featuresDir, entry.name)).catch(() => []);
    if (subFiles.some((file) => file.endsWith(".feature.ts"))) {
      targets.push(entry.name);
    }
  }
  return targets.sort();
}

/**
 * Simulates graduating a project's `governance` tier (`starter` -> `standard` -> `enterprise`)
 * without modifying disk state, rejecting downgrades (`SC4230`) and surfacing blockers/compact slices.
 */
export async function assessGovernanceUpgrade(input: {
  readonly projectDir: string;
  readonly config: SupaCloudConfig;
  readonly targetGovernance: GovernanceProfileName;
}): Promise<GovernanceUpgradeAssessment> {
  const currentGovernance: GovernanceProfileName = input.config.governance ?? "standard";
  if (GOVERNANCE_TIER_RANK[input.targetGovernance] < GOVERNANCE_TIER_RANK[currentGovernance]) {
    const blocker: Diagnostic = {
      severity: "error",
      code: "ratchet-governance-downgrade",
      errorCode: "SC4230",
      file: "supacloud.config.ts",
      message: `Governance ratchet rejected downgrade from "${currentGovernance}" to "${input.targetGovernance}".`,
      suggestion: "Keep or promote the configured governance tier instead of weakening project gates.",
    };
    return {
      currentGovernance,
      targetGovernance: input.targetGovernance,
      ready: false,
      isDowngrade: true,
      blockers: [blocker],
      warnings: [],
      autofixableBlockerCount: 0,
      compactSliceTargets: [],
      nextSteps: ["Keep or promote governance tier; downgrades are forbidden by Governance Ratchet (SC4230)."],
    };
  }

  const simulated = compileOptionsFromConfig(
    { ...input.config, governance: input.targetGovernance },
    input.projectDir,
  );
  const [checked, compactSliceTargets] = await Promise.all([
    checkProject(simulated),
    findCompactSliceTargets(simulated.rootDir),
  ]);
  const blockers = checked.diagnostics.filter((d) => d.severity === "error");
  const warnings = checked.diagnostics.filter((d) => d.severity === "warn");
  const autofixableBlockerCount = blockers.filter((d) => Boolean(d.fix)).length;
  const nextSteps: string[] = [];
  if (autofixableBlockerCount > 0) {
    nextSteps.push("Run `supacloud app heal --write` to auto-repair fixable blockers.");
  }
  if (input.targetGovernance !== "starter" && compactSliceTargets.length > 0) {
    nextSteps.push(`Optional: split compact starter slice(s) via \`supacloud app split --target ${compactSliceTargets[0]}\`.`);
  }
  if (blockers.length === 0) {
    nextSteps.push(`Run \`supacloud app upgrade --governance ${input.targetGovernance} --write\` to persist and recompile.`);
  } else if (autofixableBlockerCount < blockers.length) {
    nextSteps.push("Resolve the remaining non-autofixable blockers above before writing the upgraded tier.");
  }

  return {
    currentGovernance,
    targetGovernance: input.targetGovernance,
    ready: blockers.length === 0,
    isDowngrade: false,
    blockers,
    warnings,
    autofixableBlockerCount,
    compactSliceTargets,
    nextSteps,
  };
}

export interface AotTrustSelectorInspection {
  readonly selector: string;
  readonly schemaSymbol: string;
  readonly trustMode: ResponseSerializerTrustMode;
  readonly catalogModels: readonly string[];
  readonly promotedPathCount: number;
  readonly dateConvertedPaths: readonly string[];
  readonly elidedChecks: readonly string[];
  readonly retainedResidualChecks: readonly string[];
}

export interface AotTrustRouteInspection {
  readonly module: string;
  readonly controller: string;
  readonly handler: string;
  readonly method: string;
  readonly path: string;
  readonly executionMode: "direct" | "pipeline";
  readonly pipelineReasons: readonly AotPipelineReason[];
  readonly staticValidators: readonly string[];
  readonly staticDecoders: readonly string[];
  readonly staticSerializers: readonly string[];
  readonly serializerTrustMode?: ResponseSerializerTrustMode;
  readonly manualContract?: {
    readonly response: string;
    readonly evidence: string | null;
  };
  readonly selectors: readonly AotTrustSelectorInspection[];
  readonly fallbacks: readonly AotFallbackEntry[];
}

export interface AotTrustInspectionReport {
  readonly catalogDigest: string | null;
  readonly trustManifestDigest: string;
  readonly summary: {
    readonly totalRoutes: number;
    readonly directFastRoutes: number;
    readonly fullyStaticRoutes: number;
    readonly autoPromotedRoutes: number;
    readonly autoPromotedSelectorCount: number;
    readonly autoPromotedFieldCount: number;
    readonly manualAxiomCount: number;
    readonly fallbackCount: number;
  };
  readonly routes: readonly AotTrustRouteInspection[];
}

/**
 * Builds a developer-facing AOT & streaming field-trust inspection report joining
 * `inspectAotCoverage` with `buildTrustAxiomsManifest` proofs per route and per
 * output/streaming event selector (`200`, `ndjson`, `sse`, `sse.<eventName>`).
 */
export function inspectAotTrustReport(
  graph: ApplicationGraph,
  options: { readonly catalog?: DataCatalogDocument; readonly target?: string } = {},
): AotTrustInspectionReport {
  const coverage = inspectAotCoverage(graph, options.catalog ? { catalog: options.catalog } : {});
  const axioms = buildTrustAxiomsManifest(graph, options.catalog ? { catalog: options.catalog } : {});
  const filter = options.target?.trim().toLowerCase();

  const proofsByRouteSelector = new Map<string, typeof axioms.autoPromotedRoutes[number]>();
  for (const proof of axioms.autoPromotedRoutes) {
    proofsByRouteSelector.set(`${proof.method} ${proof.path}::${proof.selector}`, proof);
  }
  const manualByRoute = new Map<string, typeof axioms.manualTrustedRoutes[number]>();
  for (const man of axioms.manualTrustedRoutes) {
    manualByRoute.set(`${man.method} ${man.path}`, man);
  }
  const routeNodeByKey = new Map<string, ModuleNode["controllers"][number]["routes"][number]>();
  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      for (const r of ctrl.routes) {
        routeNodeByKey.set(`${r.method} ${joinRoutePaths(ctrl.path, r.path)}`, r);
      }
    }
  }

  const routes: AotTrustRouteInspection[] = [];
  for (const cov of coverage.routes) {
    const routeKey = `${cov.method} ${cov.path}`;
    if (
      filter
      && !cov.module.toLowerCase().includes(filter)
      && !cov.controller.toLowerCase().includes(filter)
      && !routeKey.toLowerCase().includes(filter)
      && !cov.handler.toLowerCase().includes(filter)
    ) {
      continue;
    }
    const routeNode = routeNodeByKey.get(routeKey);
    const manual = manualByRoute.get(routeKey);
    const isManualTrusted = cov.serializerTrustMode === "manual-trusted";
    const declaredSelectors: Array<{ selector: string; symbol: string; trustMode: ResponseSerializerTrustMode }> = [];

    if (routeNode) {
      if (routeNode.responses && Object.keys(routeNode.responses).length > 0) {
        for (const [sel, sym] of Object.entries(routeNode.responses).sort(([a], [b]) => a.localeCompare(b))) {
          const norm = /^([1-5])(?:xx|XX)$/u.exec(sel);
          const normalizedSel = norm ? `${norm[1]}XX` : sel;
          const proof = proofsByRouteSelector.get(`${routeKey}::${normalizedSel}`) ?? proofsByRouteSelector.get(`${routeKey}::${sel}`);
          declaredSelectors.push({
            selector: normalizedSel,
            symbol: sym,
            trustMode: isManualTrusted ? "manual-trusted" : (proof ? "catalog-auto-trusted" : "strict"),
          });
        }
      }
      if (routeNode.ndjson) {
        const proof = proofsByRouteSelector.get(`${routeKey}::ndjson`);
        declaredSelectors.push({
          selector: "ndjson",
          symbol: routeNode.ndjson,
          trustMode: isManualTrusted ? "manual-trusted" : (proof ? "catalog-auto-trusted" : "strict"),
        });
      }
      if (typeof routeNode.sse === "string") {
        const proof = proofsByRouteSelector.get(`${routeKey}::sse`);
        declaredSelectors.push({
          selector: "sse",
          symbol: routeNode.sse,
          trustMode: isManualTrusted ? "manual-trusted" : (proof ? "catalog-auto-trusted" : "strict"),
        });
      } else if (routeNode.sse && typeof routeNode.sse === "object") {
        for (const [ev, sym] of Object.entries(routeNode.sse).sort(([a], [b]) => a.localeCompare(b))) {
          const sel = `sse.${ev}`;
          const proof = proofsByRouteSelector.get(`${routeKey}::${sel}`);
          const evMode = cov.sseEventTrustModes?.[ev]
            ?? (isManualTrusted ? "manual-trusted" : (proof ? "catalog-auto-trusted" : "strict"));
          declaredSelectors.push({
            selector: sel,
            symbol: sym,
            trustMode: evMode,
          });
        }
      }
    }

    const selectors: AotTrustSelectorInspection[] = declaredSelectors.map((entry) => {
      const proof = proofsByRouteSelector.get(`${routeKey}::${entry.selector}`);
      const models = new Set<string>();
      const dates: string[] = [];
      const elided = new Set<string>();
      const retained = new Set<string>();
      for (const fp of proof?.fieldProofs ?? []) {
        models.add(fp.catalogModel);
        if (fp.dateEncoding) dates.push(`${fp.jsonPath}(${fp.dateEncoding})`);
        for (const e of fp.elidedChecks) elided.add(e);
        for (const r of fp.retainedResidualChecks) retained.add(r);
      }
      return {
        selector: entry.selector,
        schemaSymbol: entry.symbol,
        trustMode: entry.trustMode,
        catalogModels: [...models].sort(),
        promotedPathCount: proof?.fieldProofs.length ?? 0,
        dateConvertedPaths: dates,
        elidedChecks: [...elided].sort(),
        retainedResidualChecks: [...retained].sort(),
      };
    });

    routes.push({
      module: cov.module,
      controller: cov.controller,
      handler: cov.handler,
      method: cov.method,
      path: cov.path,
      executionMode: cov.executionMode,
      pipelineReasons: cov.pipelineReasons,
      staticValidators: cov.staticValidators,
      staticDecoders: cov.staticDecoders,
      staticSerializers: cov.staticSerializers,
      ...(cov.serializerTrustMode === undefined ? {} : { serializerTrustMode: cov.serializerTrustMode }),
      ...(manual === undefined ? {} : { manualContract: { response: manual.contractResponse, evidence: manual.evidence } }),
      selectors,
      fallbacks: cov.fallbacks,
    });
  }

  return {
    catalogDigest: axioms.catalogDigest,
    trustManifestDigest: axioms.digest,
    summary: {
      totalRoutes: coverage.summary.totalRoutes,
      directFastRoutes: coverage.summary.directFastRoutes,
      fullyStaticRoutes: coverage.summary.fullyStaticRoutes,
      autoPromotedRoutes: coverage.summary.autoPromotedRoutes ?? 0,
      autoPromotedSelectorCount: axioms.summary.autoPromotedRouteCount,
      autoPromotedFieldCount: axioms.summary.autoPromotedFieldCount,
      manualAxiomCount: axioms.summary.manualAxiomCount,
      fallbackCount: axioms.summary.aotFallbackCount,
    },
    routes,
  };
}

/** Formats `AotTrustInspectionReport` as concise developer-readable CLI text. */
export function formatAotTrustReportText(report: AotTrustInspectionReport): string {
  const s = report.summary;
  const lines: string[] = [
    `AOT & Streaming Field-Trust Report (trustDigest=${report.trustManifestDigest.slice(0, 12)}, catalog=${report.catalogDigest ? report.catalogDigest.slice(0, 12) : "none"})`,
    `  summary: routes=${s.totalRoutes}, static=${s.fullyStaticRoutes}, direct=${s.directFastRoutes}, autoPromotedRoutes=${s.autoPromotedRoutes}, autoSelectors=${s.autoPromotedSelectorCount} (${s.autoPromotedFieldCount} paths), manualAxioms=${s.manualAxiomCount}, fallbacks=${s.fallbackCount}`,
  ];
  for (const r of report.routes) {
    const modeLabel = r.serializerTrustMode ? `, trust=${r.serializerTrustMode}` : "";
    lines.push(`  - [${r.module}] ${r.method} ${r.path} -> ${r.controller}.${r.handler} (${r.executionMode}${modeLabel})`);
    if (r.manualContract) {
      lines.push(`      manual-axiom: contract.response=${r.manualContract.response} (evidence=${r.manualContract.evidence ?? "none"})`);
    }
    for (const sel of r.selectors) {
      if (sel.trustMode === "catalog-auto-trusted") {
        lines.push(
          `      [${sel.selector}] ${sel.schemaSymbol} -> catalog-auto-trusted (models=${sel.catalogModels.join(",") || "-"}, paths=${sel.promotedPathCount})`,
        );
        if (sel.dateConvertedPaths.length > 0) {
          lines.push(`        dates: ${sel.dateConvertedPaths.join(", ")}`);
        }
        lines.push(`        elided: ${sel.elidedChecks.join(", ") || "(none)"}`);
        lines.push(`        retained-residual: ${sel.retainedResidualChecks.join(", ") || "(none)"}`);
      } else {
        lines.push(`      [${sel.selector}] ${sel.schemaSymbol} -> ${sel.trustMode}`);
      }
    }
    for (const fb of r.fallbacks) {
      lines.push(`      fallback: ${fb.boundary} (${fb.symbol}) -> ${fb.reason}`);
    }
  }
  return lines.join("\n");
}
