import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type {
  ApplicationGraph,
  AspectRefNode,
  DefaultAspectsConfig,
  Diagnostic,
  GovernanceProfileName,
  ModuleBoundaryPresetName,
  ModuleNode,
  ProviderNode,
  SliceHygieneOptions,
} from "./types";
import type { ArchitectureRule } from "./architecture-governance";
import { checkProject } from "./compile";
import { compileOptionsFromConfig, type SupaCloudConfig } from "./config";
import { inspectRouteContracts } from "./route-contracts";
import { featureTransitionForRoute } from "./feature";
import { createSemanticSnapshot, type SemanticSnapshot } from "./semantic";

export interface ExecutionPlan {
  module: string;
  kind: "route" | "command" | "job";
  name: string;
  command?: string;
  /** Standard governance contract. Audit success follows the handler; custom executors may short-circuit. */
  stages: string[];
  /** Alternative stage sequences for commands with conditional execution paths. */
  stagePaths?: string[][];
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
      };
    }),
    ...(module.jobs ?? []).map((job): ExecutionPlan => ({
      module: module.name,
      kind: "job",
      name: job.name,
      stages: [...aspects(`module:${module.name}`, module.aspects), ...aspects("job", job.aspects), "jobExecutor", "handler"],
    })),
  ]);
}

export function doctorProject(
  rootDir: string,
  outDir: string,
  graph: ApplicationGraph,
  upToDate: boolean,
  diagnostics: Diagnostic[] = [],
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
  const allDiagnostics = [...(graph.diagnostics ?? []), ...diagnostics];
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
  readonly explicitAspects: readonly string[];
  readonly effectiveStages: readonly string[];
  readonly skippedAspects: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
}

export interface AspectInspectionReport {
  readonly profile?: GovernanceProfileName;
  readonly defaultAspects: {
    readonly route: ReadonlyArray<{ readonly name: string; readonly from: string }>;
    readonly command: ReadonlyArray<{ readonly name: string; readonly from: string }>;
    readonly job: ReadonlyArray<{ readonly name: string; readonly from: string }>;
  };
  readonly operations: readonly AspectOperationInspection[];
  readonly totalSkippedCount: number;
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
        const aspects = (route.aspects ?? []).map((a) => a.name);
        operations.push({
          module: mod.name,
          kind: "route",
          operation: opName,
          defaultAspects: aspects.filter((name) => defaultRouteSet.has(name)),
          explicitAspects: aspects.filter((name) => !defaultRouteSet.has(name)),
          effectiveStages: plan?.stages ?? ["handler"],
          skippedAspects: (route.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
        });
      }
    }
    for (const cmd of mod.commands) {
      if (!matchesFilter(mod.name, cmd.name) && !(cmd.className.toLowerCase().includes(filter ?? ""))) continue;
      const plan = planByKey.get(`command:${mod.name}:${cmd.name}`);
      const aspects = (cmd.aspects ?? []).map((a) => a.name);
      operations.push({
        module: mod.name,
        kind: "command",
        operation: cmd.name,
        defaultAspects: aspects.filter((name) => defaultCommandSet.has(name)),
        explicitAspects: aspects.filter((name) => !defaultCommandSet.has(name)),
        effectiveStages: plan?.stages ?? ["handler"],
        skippedAspects: (cmd.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
      });
    }
    for (const job of mod.jobs ?? []) {
      if (!matchesFilter(mod.name, job.name) && !(job.className.toLowerCase().includes(filter ?? ""))) continue;
      const plan = planByKey.get(`job:${mod.name}:${job.name}`);
      const aspects = (job.aspects ?? []).map((a) => a.name);
      operations.push({
        module: mod.name,
        kind: "job",
        operation: job.name,
        defaultAspects: aspects.filter((name) => defaultJobSet.has(name)),
        explicitAspects: aspects.filter((name) => !defaultJobSet.has(name)),
        effectiveStages: plan?.stages ?? ["handler"],
        skippedAspects: (job.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
      });
    }
  }

  return {
    ...(governanceOptions?.profile ? { profile: governanceOptions.profile } : {}),
    defaultAspects: {
      route: routeDefaults,
      command: commandDefaults,
      job: jobDefaults,
    },
    operations,
    totalSkippedCount: operations.reduce((sum, op) => sum + op.skippedAspects.length, 0),
  };
}

/** Formats `AspectInspectionReport` as human-readable onion layers and skip audit text. */
export function formatAspectInspectionText(report: AspectInspectionReport): string {
  const lines: string[] = [
    `AOP Execution & Governance Inspection (profile=${report.profile ?? "default"})`,
    `  defaultAspects.route: ${report.defaultAspects.route.map((a) => `${a.name} (${a.from})`).join(", ") || "(none)"}`,
    `  defaultAspects.command: ${report.defaultAspects.command.map((a) => `${a.name} (${a.from})`).join(", ") || "(none)"}`,
    `  defaultAspects.job: ${report.defaultAspects.job.map((a) => `${a.name} (${a.from})`).join(", ") || "(none)"}`,
    `  operations (${report.operations.length}):`,
  ];
  for (const op of report.operations) {
    lines.push(`  - [${op.module}] ${op.kind} ${op.operation}`);
    lines.push(`      onion: ${op.effectiveStages.join(" -> ")}`);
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
    ["SC4204", "SC4205", "SC4206", "SC4207", "SC4208", "SC4209", "SC4214", "SC4215"].includes(d.errorCode ?? ""),
  ).length;
  const hygieneCount = input.diagnostics.filter((d) =>
    ["SC4220", "SC4221", "SC4222"].includes(d.errorCode ?? ""),
  ).length;
  const ratchetCount = input.diagnostics.filter((d) =>
    ["SC4230", "SC4231", "SC4232", "SC4233"].includes(d.errorCode ?? ""),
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
