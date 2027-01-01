/**
 * Build-time persistent aspect introspection manifest (`Metalama 2027.0` `.mlsym` parity):
 * Emits deterministic `.supacloud/aspects.introspection.json` indexing every `Module`,
 * `Route`, `Command`, and `Job` boundary with 8-tier aspect provenance, merged `factoryArgs`,
 * route `executionMode` (`direct` vs `pipeline`), `compiledCacheKey` status, woven contracts,
 * `skipAspects`, `suppressDiagnostics`, and O(1) reverse `aspectUsageIndex`.
 */
import { collectEffectiveContractSpecs, type ContractValidatorSpec } from "./contract-codegen";
import { classifyNativeRoutePipelineReasons, routeSchemaGraphKey } from "./route-schema-aot";
import { createSemanticSnapshot } from "./semantic";
import type {
  ApplicationGraph,
  AspectDeclaredBy,
  AspectEffectKind,
  AspectOptionsStrategy,
  AspectRefNode,
  AspectSemanticRole,
  ControllerNode,
  DiagnosticSuppressionNode,
  InternalVisibilityContract,
  RouteNode,
  Scope,
  StaticAspectJsonValue,
} from "./types";
import { joinRoutePaths } from "./util";

export interface AspectIntrospectionSuppressionEntry {
  readonly code: string;
  readonly target?: string;
  readonly reason: string;
}

export interface AspectIntrospectionProvenanceEntry {
  readonly orderIndex: number;
  readonly name: string;
  readonly binding: "default" | "policy" | "explicit";
  readonly declaredBy: AspectDeclaredBy;
  readonly policyId?: string;
  readonly fabricId?: string;
  readonly requiredBy?: string;
  readonly importModule?: string;
  readonly importPath?: string;
  readonly role?: AspectSemanticRole;
  readonly effectKind?: AspectEffectKind;
  readonly optionsStrategy?: AspectOptionsStrategy;
  readonly factoryArgs?: readonly StaticAspectJsonValue[];
  readonly diScope?: Scope;
  readonly deps?: readonly string[];
  readonly experimental?: string;
  readonly internal?: InternalVisibilityContract;
}

export interface AspectIntrospectionTargetEntry {
  readonly id: string;
  readonly kind: "route" | "command" | "job";
  readonly module: string;
  readonly moduleTags: readonly string[];
  readonly name: string;
  readonly className: string;
  readonly handler?: string;
  readonly httpMethod?: RouteNode["method"];
  readonly routePath?: string;
  readonly file: string;
  readonly line?: number;
  readonly executionMode?: "direct" | "pipeline";
  readonly pipelineReasons?: readonly string[];
  readonly compiledCacheKey: boolean;
  readonly contractsCount: number;
  readonly aspects: readonly AspectIntrospectionProvenanceEntry[];
  readonly skipAspects: readonly { readonly name: string; readonly reason: string }[];
  readonly suppressDiagnostics: readonly AspectIntrospectionSuppressionEntry[];
}

export interface AspectIntrospectionModuleEntry {
  readonly name: string;
  readonly className: string;
  readonly file: string;
  readonly tags: readonly string[];
  readonly imports: readonly string[];
  readonly hasFabric: boolean;
  readonly moduleAspects: readonly string[];
  readonly suppressDiagnostics: readonly AspectIntrospectionSuppressionEntry[];
}

export interface AspectIntrospectionManifest {
  readonly schema: "supacloud.aspects.introspection.v1";
  readonly compiler: "@supacloud/compiler";
  readonly semanticHash: string;
  readonly summary: {
    readonly modules: number;
    readonly targets: number;
    readonly routes: number;
    readonly commands: number;
    readonly jobs: number;
    readonly wovenAspectBindings: number;
    readonly directRoutes: number;
    readonly pipelineRoutes: number;
    readonly activeSuppressions: number;
  };
  readonly aspectUsageIndex: Readonly<Record<string, readonly string[]>>;
  readonly modules: readonly AspectIntrospectionModuleEntry[];
  readonly targets: readonly AspectIntrospectionTargetEntry[];
}

export interface AspectIntrospectionQueryFilter {
  readonly target?: string;
  readonly module?: string;
  readonly kind?: "route" | "command" | "job";
  readonly aspect?: string;
  readonly role?: AspectSemanticRole;
  readonly declaredBy?: AspectDeclaredBy;
}

function projectSuppressions(
  list: readonly DiagnosticSuppressionNode[] | undefined,
): AspectIntrospectionSuppressionEntry[] {
  if (!list || list.length === 0) return [];
  return list.map((s) => ({
    code: s.code,
    ...(s.target !== undefined ? { target: s.target } : {}),
    reason: s.reason,
  }));
}

function projectAspectRef(
  asp: AspectRefNode,
  orderIndex: number,
  fallbackDeclaredBy: AspectDeclaredBy,
): AspectIntrospectionProvenanceEntry {
  return {
    orderIndex,
    name: asp.name,
    binding: asp.binding ?? "explicit",
    declaredBy: asp.declaredBy ?? fallbackDeclaredBy,
    ...(asp.policyId !== undefined ? { policyId: asp.policyId } : {}),
    ...(asp.fabricId !== undefined ? { fabricId: asp.fabricId } : {}),
    ...(asp.requiredBy !== undefined ? { requiredBy: asp.requiredBy } : {}),
    ...(asp.importModule !== undefined ? { importModule: asp.importModule } : {}),
    ...(asp.importPath !== undefined ? { importPath: asp.importPath } : {}),
    ...(asp.role !== undefined ? { role: asp.role } : {}),
    ...(asp.effectKind !== undefined ? { effectKind: asp.effectKind } : {}),
    ...(asp.optionsStrategy !== undefined ? { optionsStrategy: asp.optionsStrategy } : {}),
    ...(asp.factoryArgs !== undefined && asp.factoryArgs.length > 0 ? { factoryArgs: asp.factoryArgs } : {}),
    ...(asp.diScope !== undefined ? { diScope: asp.diScope } : {}),
    ...(asp.deps !== undefined && asp.deps.length > 0 ? { deps: [...asp.deps] } : {}),
    ...(asp.experimental !== undefined ? { experimental: asp.experimental } : {}),
    ...(asp.internal !== undefined ? { internal: asp.internal } : {}),
  };
}

const READ_CACHE_NAMES = new Set([
  "readCacheAspect",
  "createReadCacheAspect",
  "injectableReadCacheAspect",
  "profileReadCacheAspect",
  "requestMemoizeAspect",
  "createRequestMemoizeAspect",
]);

function routeQualifiesForCompiledCacheKey(
  graph: ApplicationGraph,
  ctrl: ControllerNode,
  route: RouteNode,
): boolean {
  if (route.method !== "GET" && route.method !== "HEAD") return false;
  const weavesReadCache = (route.aspects ?? []).some(
    (a) => a.role === "read-cache" || READ_CACHE_NAMES.has(a.name),
  );
  if (!weavesReadCache) return false;
  if (route.params) {
    const pKey = routeSchemaGraphKey(ctrl.schemaImports?.[route.params], route.params);
    if (!graph.routeSchemas?.[pKey]) return false;
  }
  if (route.query) {
    const qKey = routeSchemaGraphKey(ctrl.schemaImports?.[route.query], route.query);
    if (!graph.routeSchemas?.[qKey]) return false;
  }
  return true;
}

export function buildAspectIntrospectionManifest(
  graph: ApplicationGraph,
  options: { readonly contracts?: readonly ContractValidatorSpec[] } = {},
): AspectIntrospectionManifest {
  const semantic = createSemanticSnapshot(graph);
  const effectiveContracts = collectEffectiveContractSpecs(graph, options.contracts);

  const countContractsFor = (
    kind: "route" | "command" | "job",
    opName: string,
  ): number => {
    let total = 0;
    for (const spec of effectiveContracts) {
      if (!spec.target) continue;
      if (kind === "route" && spec.target.route === opName) total += spec.fields.length;
      else if (kind === "command" && spec.target.command === opName) total += spec.fields.length;
      else if (kind === "job" && spec.target.job === opName) total += spec.fields.length;
    }
    return total;
  };

  const realModules = [...graph.modules]
    .filter((m) => m.className !== "SupaCloudRootProviders")
    .sort((a, b) => a.name.localeCompare(b.name));

  const moduleEntries: AspectIntrospectionModuleEntry[] = [];
  const targets: AspectIntrospectionTargetEntry[] = [];
  const usageMap = new Map<string, Set<string>>();

  let routesCount = 0;
  let commandsCount = 0;
  let jobsCount = 0;
  let directRoutes = 0;
  let pipelineRoutes = 0;
  let wovenAspectBindings = 0;
  let activeSuppressions = 0;

  const recordUsage = (aspectName: string, targetId: string): void => {
    let bucket = usageMap.get(aspectName);
    if (!bucket) {
      bucket = new Set<string>();
      usageMap.set(aspectName, bucket);
    }
    bucket.add(targetId);
  };

  for (const mod of realModules) {
    const modSupps = projectSuppressions(mod.suppressDiagnostics);
    activeSuppressions += modSupps.length;
    moduleEntries.push({
      name: mod.name,
      className: mod.className,
      file: mod.file,
      tags: [...(mod.tags ?? [])].sort(),
      imports: [...mod.imports].sort(),
      hasFabric: Boolean(mod.fabric),
      moduleAspects: (mod.aspects ?? []).map((a) => a.name),
      suppressDiagnostics: modSupps,
    });

    for (const ctrl of [...mod.controllers].sort((a, b) => a.className.localeCompare(b.className))) {
      activeSuppressions += ctrl.suppressDiagnostics?.length ?? 0;
      for (const route of ctrl.routes) {
        routesCount += 1;
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const opName = `${route.method} ${fullPath}`;
        const targetId = `route:${mod.name}:${opName}`;
        const pipelineReasons = classifyNativeRoutePipelineReasons(mod, ctrl, route);
        const executionMode = pipelineReasons.length > 0 ? "pipeline" : "direct";
        if (executionMode === "direct") directRoutes += 1;
        else pipelineRoutes += 1;

        const effectiveAspects = [
          ...(mod.aspects ?? []).map((a) => ({ ...a, declaredBy: a.declaredBy ?? ("module" as const) })),
          ...(route.aspects ?? []),
        ];
        const provenance = effectiveAspects.map((a, idx) => projectAspectRef(a, idx, "route"));
        wovenAspectBindings += provenance.length;
        for (const p of provenance) recordUsage(p.name, targetId);

        const supps = [
          ...projectSuppressions(ctrl.suppressDiagnostics),
          ...projectSuppressions(route.suppressDiagnostics),
        ];
        activeSuppressions += route.suppressDiagnostics?.length ?? 0;
        const inlineCount = route.contracts?.length ?? 0;
        const specCount = countContractsFor("route", opName);

        targets.push({
          id: targetId,
          kind: "route",
          module: mod.name,
          moduleTags: [...(mod.tags ?? [])].sort(),
          name: opName,
          className: ctrl.className,
          handler: route.handler,
          httpMethod: route.method,
          routePath: fullPath,
          file: ctrl.file,
          executionMode,
          ...(pipelineReasons.length > 0 ? { pipelineReasons } : {}),
          compiledCacheKey: routeQualifiesForCompiledCacheKey(graph, ctrl, route),
          contractsCount: Math.max(inlineCount, specCount),
          aspects: provenance,
          skipAspects: [
            ...(ctrl.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
            ...(route.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
          ],
          suppressDiagnostics: supps,
        });
      }
    }

    for (const cmd of [...mod.commands].sort((a, b) => a.name.localeCompare(b.name))) {
      commandsCount += 1;
      const targetId = `command:${mod.name}:${cmd.name}`;
      const effectiveAspects = [
        ...(mod.aspects ?? []).map((a) => ({ ...a, declaredBy: a.declaredBy ?? ("module" as const) })),
        ...(cmd.aspects ?? []),
      ];
      const provenance = effectiveAspects.map((a, idx) => projectAspectRef(a, idx, "command"));
      wovenAspectBindings += provenance.length;
      for (const p of provenance) recordUsage(p.name, targetId);

      const supps = projectSuppressions(cmd.suppressDiagnostics);
      activeSuppressions += supps.length;
      const inlineCount = cmd.contracts?.length ?? 0;
      const specCount = countContractsFor("command", cmd.name);

      targets.push({
        id: targetId,
        kind: "command",
        module: mod.name,
        moduleTags: [...(mod.tags ?? [])].sort(),
        name: cmd.name,
        className: cmd.className,
        file: cmd.file ?? mod.file,
        ...(cmd.line !== undefined ? { line: cmd.line } : {}),
        compiledCacheKey: false,
        contractsCount: Math.max(inlineCount, specCount),
        aspects: provenance,
        skipAspects: (cmd.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
        suppressDiagnostics: supps,
      });
    }

    for (const job of [...(mod.jobs ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
      jobsCount += 1;
      const targetId = `job:${mod.name}:${job.name}`;
      const provenance = (job.aspects ?? []).map((a, idx) => projectAspectRef(a, idx, "job"));
      wovenAspectBindings += provenance.length;
      for (const p of provenance) recordUsage(p.name, targetId);

      const supps = projectSuppressions(job.suppressDiagnostics);
      activeSuppressions += supps.length;
      const inlineCount = job.contracts?.length ?? 0;
      const specCount = countContractsFor("job", job.name);

      targets.push({
        id: targetId,
        kind: "job",
        module: mod.name,
        moduleTags: [...(mod.tags ?? [])].sort(),
        name: job.name,
        className: job.className,
        file: job.file ?? mod.file,
        compiledCacheKey: false,
        contractsCount: Math.max(inlineCount, specCount),
        aspects: provenance,
        skipAspects: (job.skipAspects ?? []).map((s) => ({ name: s.name, reason: s.reason })),
        suppressDiagnostics: supps,
      });
    }
  }

  targets.sort((a, b) => a.id.localeCompare(b.id));
  const sortedUsageEntries = [...usageMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([aspectName, ids]) => [aspectName, [...ids].sort()] as const);

  return {
    schema: "supacloud.aspects.introspection.v1",
    compiler: "@supacloud/compiler",
    semanticHash: semantic.semanticHash,
    summary: {
      modules: moduleEntries.length,
      targets: targets.length,
      routes: routesCount,
      commands: commandsCount,
      jobs: jobsCount,
      wovenAspectBindings,
      directRoutes,
      pipelineRoutes,
      activeSuppressions,
    },
    aspectUsageIndex: Object.fromEntries(sortedUsageEntries),
    modules: moduleEntries,
    targets,
  };
}

export function renderAspectIntrospectionJson(
  graph: ApplicationGraph,
  options: { readonly contracts?: readonly ContractValidatorSpec[] } = {},
): string {
  return `${JSON.stringify(buildAspectIntrospectionManifest(graph, options), null, 2)}\n`;
}

export function queryAspectIntrospectionManifest(
  manifest: AspectIntrospectionManifest,
  filter: AspectIntrospectionQueryFilter = {},
): readonly AspectIntrospectionTargetEntry[] {
  let candidates = manifest.targets;
  if (filter.aspect) {
    const indexedIds = new Set(manifest.aspectUsageIndex[filter.aspect] ?? []);
    candidates = candidates.filter((t) => indexedIds.has(t.id));
  }
  return candidates.filter((entry) => {
    if (filter.module && entry.module !== filter.module) return false;
    if (filter.kind && entry.kind !== filter.kind) return false;
    if (filter.target) {
      const q = filter.target;
      const matchesTarget =
        entry.id === q
        || entry.name === q
        || entry.module === q
        || entry.className === q
        || (entry.handler !== undefined && `${entry.className}.${entry.handler}` === q)
        || entry.name.includes(q);
      if (!matchesTarget) return false;
    }
    if (filter.role && !entry.aspects.some((a) => a.role === filter.role)) return false;
    if (filter.declaredBy && !entry.aspects.some((a) => a.declaredBy === filter.declaredBy)) return false;
    return true;
  });
}

export function formatAspectIntrospectionText(
  manifest: AspectIntrospectionManifest,
  filter: AspectIntrospectionQueryFilter = {},
): string {
  const matched = queryAspectIntrospectionManifest(manifest, filter);
  const lines: string[] = [
    `ASPECT INTROSPECTION (${manifest.schema}) semantic=${manifest.semanticHash}`,
    `summary: ${manifest.summary.modules} module(s), ${manifest.summary.targets} target(s) (${manifest.summary.routes} routes [${manifest.summary.directRoutes} direct / ${manifest.summary.pipelineRoutes} pipeline], ${manifest.summary.commands} commands, ${manifest.summary.jobs} jobs), ${manifest.summary.wovenAspectBindings} binding(s)`,
  ];
  for (const target of matched) {
    const modeTag = target.executionMode ? ` [${target.executionMode}${target.compiledCacheKey ? ", compiledCacheKey" : ""}]` : "";
    const chain = target.aspects.length === 0
      ? "(none)"
      : target.aspects
          .map((a) => `${a.name}<${a.declaredBy}${a.role ? `:${a.role}` : ""}>`)
          .join(" -> ");
    lines.push(`  [${target.kind}] ${target.module} :: ${target.name}${modeTag} => ${chain}`);
  }
  return lines.join("\n");
}
