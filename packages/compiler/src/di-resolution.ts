import { canonical } from "./delivery-files";
import type { ApplicationGraph, AspectRefNode, ControllerNode, DependencyOptions, Diagnostic, ModuleNode, ProviderNode, Scope } from "./types";
import { isJobContextToken, isRequestContextToken } from "./util";

export interface DependencyFlags { self?: boolean; skipSelf?: boolean }
export interface StaticProvider { module: ModuleNode; provider: ProviderNode }
export type DependencyResolution =
  | { kind: "provider"; relation: "local" | "imported" | "root"; target: StaticProvider }
  | { kind: "context"; scope: "request" | "job" }
  | { kind: "external" }
  | { kind: "missing" }
  | { kind: "ambiguous"; candidates: StaticProvider[] };

export interface DependencyFlagOwner {
  dependencyOptions?: DependencyOptions[] | undefined;
  optionalDeps?: string[] | undefined;
  selfDeps?: string[] | undefined;
  skipSelfDeps?: string[] | undefined;
  hostDeps?: string[] | undefined;
}

export function dependencyFlags(
  owner: DependencyFlagOwner,
  token: string, index = 0,
): { optional: boolean; self: boolean; skipSelf: boolean; host: boolean } {
  const parameter = owner.dependencyOptions?.[index];
  return parameter ? { optional: parameter.optional === true, self: parameter.self === true, skipSelf: parameter.skipSelf === true, host: parameter.host === true }
    : { optional: owner.optionalDeps?.includes(token) === true, self: owner.selfDeps?.includes(token) === true,
        skipSelf: owner.skipSelfDeps?.includes(token) === true, host: owner.hostDeps?.includes(token) === true };
}

const CANONICAL_BUILTIN_TOKEN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  READ_CACHE_STORE: ["READ_CACHE_STORE", "READ_CACHE_STORE_PORT"],
  READ_CACHE_STORE_PORT: ["READ_CACHE_STORE_PORT", "READ_CACHE_STORE"],
  CACHING_PROFILES: ["CACHING_PROFILES", "CACHING_PROFILES_PORT"],
  CACHING_PROFILES_PORT: ["CACHING_PROFILES_PORT", "CACHING_PROFILES"],
  CACHE_LOCK_MANAGER: ["CACHE_LOCK_MANAGER", "CACHE_LOCK_MANAGER_PORT"],
  CACHE_LOCK_MANAGER_PORT: ["CACHE_LOCK_MANAGER_PORT", "CACHE_LOCK_MANAGER"],
  RATE_LIMIT_STORE: ["RATE_LIMIT_STORE", "RATE_LIMIT_STORE_PORT"],
  RATE_LIMIT_STORE_PORT: ["RATE_LIMIT_STORE_PORT", "RATE_LIMIT_STORE"],
  METRICS_COLLECTOR: ["METRICS_COLLECTOR", "METRICS_COLLECTOR_PORT"],
  METRICS_COLLECTOR_PORT: ["METRICS_COLLECTOR_PORT", "METRICS_COLLECTOR"],
};

export function expandCanonicalTokenAliases(token: string): readonly string[] {
  return CANONICAL_BUILTIN_TOKEN_ALIASES[token] ?? [token];
}

function matchesTokenOrCanonicalAlias(candidateToken: string, requestedToken: string): boolean {
  if (candidateToken === requestedToken) return true;
  const aliases = CANONICAL_BUILTIN_TOKEN_ALIASES[requestedToken];
  return aliases !== undefined && aliases.includes(candidateToken);
}

function uniqueProviders(providers: StaticProvider[]): StaticProvider[] {
  return [...new Map(providers.map(item => [`${item.module.name}:${item.provider.token}`, item])).values()];
}

/** Follow only explicit public exports; a diamond preserves the original instance. */
export function exportedProviders(graph: ApplicationGraph, module: ModuleNode, token: string, seen = new Set<string>()): StaticProvider[] {
  if (seen.has(module.name)) return [];
  const ancestry = new Set(seen).add(module.name);
  const aliases = expandCanonicalTokenAliases(token);
  const direct = aliases.some(alias => module.exports.includes(alias));
  const own = direct
    ? (module.providers.find(provider => provider.token === token)
      ?? module.providers.find(provider => matchesTokenOrCanonicalAlias(provider.token, token)))
    : undefined;
  if (own) return [{ module, provider: own }];
  return uniqueProviders(module.imports.flatMap(name => {
    const imported = graph.modules.find(candidate => candidate.name === name);
    return imported && (direct || module.exports.includes(imported.name) || module.exports.includes(imported.className))
      ? exportedProviders(graph, imported, token, ancestry) : [];
  }));
}

/** One compile-time resolution rule for validation, generated factories and manifests. */
export function resolveDependency(
  graph: ApplicationGraph, module: ModuleNode, token: string, scope: Scope = "application", flags: DependencyFlags = {},
): DependencyResolution {
  if (flags.self && flags.skipSelf) return { kind: "missing" };
  const contextScope = isRequestContextToken(token, graph.tokenNames) ? "request"
    : isJobContextToken(token, graph.tokenNames) ? "job" : undefined;
  if (contextScope) return flags.skipSelf ? { kind: "missing" } : { kind: "context", scope: contextScope };
  const own = module.providers.find(provider => provider.token === token)
    ?? module.providers.find(provider => matchesTokenOrCanonicalAlias(provider.token, token));
  if (own && (!flags.self || own.scope === scope) && (!flags.skipSelf || (scope !== "application" && own.scope === "application"))) {
    return { kind: "provider", relation: "local", target: { module, provider: own } };
  }
  if (flags.self) return { kind: "missing" };
  const imported = uniqueProviders(module.imports.flatMap(name => {
    const dependency = graph.modules.find(candidate => candidate.name === name);
    return dependency ? exportedProviders(graph, dependency, token) : [];
  }));
  if (imported.length > 1) return { kind: "ambiguous", candidates: imported };
  if (imported[0]) return { kind: "provider", relation: "imported", target: imported[0] };
  const roots = uniqueProviders(graph.modules.flatMap(candidate => candidate.providers
    .filter(provider => matchesTokenOrCanonicalAlias(provider.token, token) && provider.providedIn === "root"
      && !(flags.skipSelf && scope === "application" && candidate === module))
    .map(provider => ({ module: candidate, provider }))));
  if (roots.length > 1) return { kind: "ambiguous", candidates: roots };
  if (roots[0]) return { kind: "provider", relation: "root", target: roots[0] };
  const aliases = expandCanonicalTokenAliases(token);
  return aliases.some(alias => graph.externalTokens.includes(alias)) ? { kind: "external" } : { kind: "missing" };
}

/** Unique identity for a woven aspect instance, distinguishing parameterized factory calls by canonical args. */
export function wovenAspectInstanceKey(aspect: AspectRefNode): string {
  if (aspect.factoryArgs === undefined) return aspect.name;
  return `${aspect.importModule ?? aspect.importPath ?? ""}::${aspect.name}::${canonical(aspect.factoryArgs)}`;
}

/** Collects unique woven aspect references within a module (preserving DI metadata and distinct factoryArgs tuples). */
export function collectModuleWovenAspects(module: ModuleNode): AspectRefNode[] {
  const seen = new Map<string, AspectRefNode>();
  const record = (items?: readonly AspectRefNode[]) => {
    for (const aspect of items ?? []) {
      const key = wovenAspectInstanceKey(aspect);
      const existing = seen.get(key);
      if (!existing || ((existing.deps === undefined && existing.diScope === undefined) && (aspect.deps !== undefined || aspect.diScope !== undefined))) {
        seen.set(key, aspect);
      }
    }
  };
  record(module.aspects);
  for (const ctrl of module.controllers) {
    for (const route of ctrl.routes) record(route.aspects);
  }
  for (const command of module.commands) record(command.aspects);
  for (const job of module.jobs ?? []) record(job.aspects);
  return [...seen.values()];
}

export type ModuleFabricAccessEdge =
  | { readonly consumer: ModuleNode; readonly target: ModuleNode; readonly kind: "direct-import" }
  | { readonly consumer: ModuleNode; readonly target: ModuleNode; readonly kind: "re-exported-module"; readonly chain: readonly string[] }
  | { readonly consumer: ModuleNode; readonly target: ModuleNode; readonly kind: "re-exported-provider"; readonly token: string }
  | { readonly consumer: ModuleNode; readonly target: ModuleNode; readonly kind: "root-provider"; readonly token: string }
  | { readonly consumer: ModuleNode; readonly target: ModuleNode; readonly kind: "transitive-import"; readonly chain: readonly string[] };

/**
 * Computes effective cross-module consumption edges toward `targetModule`:
 * - Direct `module.imports`
 * - Whole-module re-export chains (`A --imports--> B` where `B` exports `targetModule`)
 * - Re-exported provider consumption (`A` resolves an imported provider owned by `targetModule`)
 * - `providedIn: "root"` cross-module DI resolution (`A` resolves a root provider owned by `targetModule`)
 * - Multi-hop transitive `module.imports` chains when `includeTransitive === true`
 */
export function collectModuleConsumers(
  graph: ApplicationGraph,
  targetModule: ModuleNode,
  options?: { readonly includeTransitive?: boolean },
): ModuleFabricAccessEdge[] {
  const byName = new Map<string, ModuleNode>(graph.modules.map((m) => [m.name, m]));
  const edges = new Map<string, ModuleFabricAccessEdge>();

  const findShortestImportChain = (
    start: ModuleNode,
    requirePublicModuleReExport: boolean,
  ): readonly string[] | undefined => {
    const queue: Array<{ readonly mod: ModuleNode; readonly path: readonly string[] }> = [];
    const seen = new Set<string>([start.name]);
    for (const imp of start.imports) {
      const nextMod = byName.get(imp);
      if (!nextMod || seen.has(nextMod.name)) continue;
      seen.add(nextMod.name);
      queue.push({ mod: nextMod, path: [start.name, nextMod.name] });
    }
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.mod.name === targetModule.name) {
        return current.path;
      }
      for (const imp of current.mod.imports) {
        const nextMod = byName.get(imp);
        if (!nextMod || seen.has(nextMod.name)) continue;
        if (
          requirePublicModuleReExport
          && !current.mod.exports.includes(nextMod.name)
          && !current.mod.exports.includes(nextMod.className)
        ) {
          continue;
        }
        seen.add(nextMod.name);
        queue.push({ mod: nextMod, path: [...current.path, nextMod.name] });
      }
    }
    return undefined;
  };

  for (const consumer of graph.modules) {
    if (consumer.name === targetModule.name) continue;

    // 1. Direct module import
    if (consumer.imports.includes(targetModule.name)) {
      edges.set(consumer.name, { consumer, target: targetModule, kind: "direct-import" });
      continue;
    }

    // 2. Explicit whole-module re-export chain (e.g. A imports B, B imports & exports C)
    const reExportChain = findShortestImportChain(consumer, true);
    if (reExportChain && reExportChain.length > 2) {
      edges.set(consumer.name, {
        consumer,
        target: targetModule,
        kind: "re-exported-module",
        chain: reExportChain,
      });
      continue;
    }

    // 3. Re-exported provider token or cross-module `providedIn: "root"` provider resolved via DI
    let matchedDiEdge: ModuleFabricAccessEdge | undefined;
    const inspectDep = (
      token: string,
      scope: Scope,
      flags: DependencyFlags,
    ): void => {
      if (matchedDiEdge) return;
      const res = resolveDependency(graph, consumer, token, scope, flags);
      if (res.kind !== "provider" || res.target.module.name !== targetModule.name) return;
      if (res.relation === "imported") {
        matchedDiEdge = {
          consumer,
          target: targetModule,
          kind: "re-exported-provider",
          token,
        };
      } else if (res.relation === "root") {
        matchedDiEdge = {
          consumer,
          target: targetModule,
          kind: "root-provider",
          token,
        };
      }
    };

    for (const owner of [...consumer.providers, ...consumer.controllers]) {
      for (const [idx, dep] of owner.deps.entries()) {
        inspectDep(dep, owner.scope, dependencyFlags(owner, dep, idx));
      }
      if (owner && "useExisting" in owner && owner.useExisting) {
        inspectDep(owner.useExisting, owner.scope, {});
      }
    }
    for (const aspect of collectModuleWovenAspects(consumer)) {
      const scope = aspect.diScope ?? "application";
      for (const [idx, dep] of (aspect.deps ?? []).entries()) {
        inspectDep(dep, scope, dependencyFlags({ dependencyOptions: aspect.dependencyOptions }, dep, idx));
      }
    }
    if (matchedDiEdge) {
      edges.set(consumer.name, matchedDiEdge);
      continue;
    }

    // 4. Multi-hop transitive module import chain when `includeTransitive` is requested
    if (options?.includeTransitive === true) {
      const transitiveChain = findShortestImportChain(consumer, false);
      if (transitiveChain && transitiveChain.length > 2) {
        edges.set(consumer.name, {
          consumer,
          target: targetModule,
          kind: "transitive-import",
          chain: transitiveChain,
        });
      }
    }
  }

  return [...edges.values()];
}

/** Includes implicit root dependencies required before a module factory can run. */
export function moduleDependencies(graph: ApplicationGraph, module: ModuleNode): string[] {
  const dependencies = new Set(module.imports);
  for (const owner of [...module.providers, ...module.controllers].filter(item => item.scope === "application")) {
    for (const [index, token] of owner.deps.entries()) {
      const resolution = resolveDependency(graph, module, token, owner.scope, dependencyFlags(owner, token, index));
      if (resolution.kind === "provider" && resolution.target.module !== module) dependencies.add(resolution.target.module.name);
    }
  }
  for (const aspect of collectModuleWovenAspects(module)) {
    const scope = aspect.diScope ?? "application";
    if (scope !== "application" || !aspect.deps || aspect.deps.length === 0) continue;
    for (const [index, token] of aspect.deps.entries()) {
      const resolution = resolveDependency(graph, module, token, scope, dependencyFlags({ dependencyOptions: aspect.dependencyOptions }, token, index));
      if (resolution.kind === "provider" && resolution.target.module !== module) dependencies.add(resolution.target.module.name);
    }
  }
  return [...dependencies];
}

export function scopeCanDependOn(owner: Scope, dependency: Scope): boolean {
  return dependency === "application" || owner === dependency;
}

const blockingCodes = new Set([
  "runtime-injection-disallowed", "command-executor-bypass", "circular-dependency", "circular-existing-alias",
  "circular-module-import", "scope-violation", "module-boundary", "module-boundary-violation", "duplicate-token", "duplicate-module",
  "unresolved-token", "missing-deps", "provider-type-mismatch", "unsupported-provider-helper", "missing-token-factory", "unresolved-alias-target", "self-dependency-violation", "skip-self-dependency-violation", "export-unprovided-token", "self-referencing-alias",
  "ambiguous-dependency", "conflicting-injection-flags", "cross-module-scoped-dependency", "mixed-multi-provider-scopes",
  "effect-contract-required",
  "dynamic-aspect-reference", "invalid-aspect-reference", "aspect-operation-mismatch", "invalid-skip-aspect", "aspect-policy-conflict",
  "aspect-order-cycle", "aspect-ineligible-target", "aspect-target-contract-violation", "fabric-importer-violation", "experimental-dependency-usage",
  "aspect-mutable-closure-state", "invalid-or-stale-diagnostic-suppression", "aspect-mutual-exclusion-violation",
]);
/** Invalid static wiring never becomes an executable artifact, including writeOnError. */
export function blocksStaticCompilation(diagnostic: Diagnostic): boolean {
  return diagnostic.severity === "error" && blockingCodes.has(diagnostic.code);
}
