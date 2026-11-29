import { existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { ApplicationGraph, AspectRefNode, Diagnostic, ModuleNode, ProviderNode } from "./types";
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
    readTransport: "postgrest-supabase-js";
    /**
     * Write paths on the one PostgreSQL database.
     * ordinaryCrud is PostgREST and @supabase/supabase-js for low-risk CRUD.
     * compilerLane is the compiler-application Command boundary.
     */
    writeTransport: {
      ordinaryCrud: "postgrest-supabase-js";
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
export function createContextPack(graph: ApplicationGraph, subject: string, snapshot?: SemanticSnapshot): ContextPack {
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
      readTransport: "postgrest-supabase-js",
      writeTransport: {
        ordinaryCrud: "postgrest-supabase-js",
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
