import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import {
  BUILTIN_ASPECT_INTRINSIC_META,
  OPTIONAL_ARG_BUILTIN_ASPECT_FACTORIES,
  extractStaticAspectMetadataForSpec,
  type ExtractedStaticAspectMetadata,
} from "./aspect-metadata-ast";
import { lowerControllerFabricsFromGraph, lowerModuleFabricsFromGraph } from "./config";
import {
  collectEffectiveContractSpecs,
  resolveAutoWovenContractRefsForGraph,
  type ContractValidatorSpec,
} from "./contract-codegen";
import { canonical } from "./delivery-files";
import { collectModuleWovenAspects, expandCanonicalTokenAliases } from "./di-resolution";
import { featureTransitionForRoute } from "./feature";
import type {
  ApplicationGraph,
  AspectEligibilityConfig,
  AspectOrderConfig,
  AspectPolicyConfig,
  AspectPolicyTarget,
  AspectRefNode,
  AspectRulesMap,
  AspectSkipNode,
  AspectTargetContractConfig,
  DefaultAspectsConfig,
  Diagnostic,
  DiagnosticFix,
  RouteAuth,
  RouteNode,
  StaticAspectJsonValue,
  StaticAspectRefSpec,
} from "./types";
import { joinRoutePaths } from "./util";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

function isLocalAspectSpecifier(specifier: string): boolean {
  return specifier.startsWith("./")
    || specifier.startsWith("../")
    || specifier.startsWith("/")
    || specifier.startsWith("src/")
    || /\.(?:ts|mts|js|mjs|cts)$/.test(specifier);
}

function isInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath).split(sep).join("/");
  return rel !== ".." && !rel.startsWith("../") && rel !== "";
}

function resolveExistingLocalFile(
  projectRoot: string,
  rootDir: string,
  specifier: string,
  relativeBaseDir?: string,
): string | undefined {
  const bases = [
    ...(relativeBaseDir ? [relativeBaseDir] : []),
    projectRoot,
    rootDir,
  ];
  const suffixes = ["", ".ts", ".mts", ".js", ".mjs", "/index.ts", "/index.mts", "/index.js"];
  for (const base of bases) {
    for (const suffix of suffixes) {
      const candidate = resolve(base, `${specifier}${suffix}`);
      if (!isInsideDir(projectRoot, candidate) && candidate !== projectRoot) {
        continue;
      }
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

async function fileExportsSymbol(absFile: string, symbolName: string, visited = new Set<string>()): Promise<boolean> {
  if (visited.has(absFile)) return false;
  visited.add(absFile);
  const content = await readFile(absFile, "utf8");
  const ast = await ts.createSourceFile(absFile, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  for (const stmt of ast.statements) {
    if (
      ts.isFunctionDeclaration(stmt)
      && stmt.name?.text === symbolName
      && (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    ) {
      return true;
    }
    if (
      ts.isVariableStatement(stmt)
      && (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === symbolName) {
          return true;
        }
      }
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.name.text === symbolName) {
            return true;
          }
        }
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const subSpec = stmt.moduleSpecifier.text;
        if (subSpec.startsWith(".")) {
          const projectRoot = dirname(absFile);
          const subResolved = resolveExistingLocalFile(dirname(projectRoot), projectRoot, subSpec, dirname(absFile));
          if (subResolved && await fileExportsSymbol(subResolved, symbolName, visited)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

type AspectMetadataCache = Map<string, Promise<ExtractedStaticAspectMetadata>>;

function getCachedIntrinsicMetadata(
  projectRoot: string,
  rootDir: string,
  fromSpecifier: string,
  symbolName: string,
  cache: AspectMetadataCache,
  relativeBaseDir?: string,
  factoryArgs?: readonly StaticAspectJsonValue[],
): Promise<ExtractedStaticAspectMetadata> {
  const argsSuffix = factoryArgs !== undefined ? `::args=${canonical(factoryArgs)}` : "";
  const key = `${relativeBaseDir ?? ""}::${fromSpecifier}::${symbolName}${argsSuffix}`;
  const existing = cache.get(key);
  if (existing) return existing;
  const resolvedLocal = isLocalAspectSpecifier(fromSpecifier)
    ? resolveExistingLocalFile(projectRoot, rootDir, fromSpecifier, relativeBaseDir)
    : undefined;
  const pending = extractStaticAspectMetadataForSpec({
    symbolName,
    ...(isLocalAspectSpecifier(fromSpecifier)
      ? (resolvedLocal ? { resolvedLocalFile: resolvedLocal } : {})
      : { importModule: fromSpecifier }),
    projectRoot,
    ...(factoryArgs !== undefined ? { factoryArgs } : {}),
  });
  cache.set(key, pending);
  return pending;
}

function mergeAspectIntrinsicMetadata(
  ref: AspectRefNode,
  meta: ExtractedStaticAspectMetadata,
): AspectRefNode {
  return {
    ...ref,
    ...(ref.optionsStrategy === undefined && meta.optionsStrategy !== undefined
      ? { optionsStrategy: meta.optionsStrategy }
      : {}),
    ...(ref.inheritable === undefined && meta.inheritable !== undefined
      ? { inheritable: meta.inheritable }
      : {}),
    ...(ref.experimental === undefined && meta.experimental !== undefined
      ? { experimental: meta.experimental }
      : {}),
    ...(ref.effectKind === undefined && meta.effectKind !== undefined ? { effectKind: meta.effectKind } : {}),
    ...(ref.role === undefined && meta.role !== undefined ? { role: meta.role } : {}),
    ...(ref.intrinsicOrder === undefined && meta.intrinsicOrder !== undefined
      ? { intrinsicOrder: meta.intrinsicOrder }
      : {}),
    ...(ref.intrinsicEligibility === undefined && meta.intrinsicEligibility !== undefined
      ? { intrinsicEligibility: meta.intrinsicEligibility }
      : {}),
    ...(ref.intrinsicTargetContract === undefined && meta.intrinsicTargetContract !== undefined
      ? { intrinsicTargetContract: meta.intrinsicTargetContract }
      : {}),
    ...(ref.intrinsicRequires === undefined && meta.intrinsicRequires !== undefined
      ? { intrinsicRequires: meta.intrinsicRequires }
      : {}),
    ...(ref.intrinsicConflictsWith === undefined && meta.intrinsicConflictsWith !== undefined
      ? { intrinsicConflictsWith: meta.intrinsicConflictsWith }
      : {}),
    ...(ref.deps === undefined && meta.deps !== undefined ? { deps: meta.deps } : {}),
    ...(ref.dependencyOptions === undefined && meta.dependencyOptions !== undefined
      ? { dependencyOptions: meta.dependencyOptions }
      : {}),
    ...(ref.diScope === undefined && meta.diScope !== undefined ? { diScope: meta.diScope } : {}),
  };
}

async function hydrateExplicitAspectRef(
  ref: AspectRefNode,
  projectRoot: string,
  rootDir: string,
  metaCache: AspectMetadataCache,
): Promise<AspectRefNode> {
  if (ref.declaredBy === "contracts" || ref.importModule === "./contracts") {
    return ref;
  }
  if (ref.importModule) {
    const meta = await getCachedIntrinsicMetadata(
      projectRoot,
      rootDir,
      ref.importModule,
      ref.name,
      metaCache,
      undefined,
      ref.factoryArgs,
    );
    return mergeAspectIntrinsicMetadata(ref, meta);
  }
  const localRel = ref.file ?? ref.importPath;
  if (localRel) {
    const spec = localRel.startsWith(".") || localRel.startsWith("/") ? localRel : `./${localRel}`;
    const meta = await getCachedIntrinsicMetadata(
      projectRoot,
      rootDir,
      spec,
      ref.name,
      metaCache,
      undefined,
      ref.factoryArgs,
    );
    return mergeAspectIntrinsicMetadata(ref, meta);
  }
  return ref;
}

type AspectConfigOrigin =
  | { readonly kind: "default"; readonly boundary: AspectPolicyTarget }
  | {
      readonly kind: "policy";
      readonly policyId: string;
      readonly fabricId?: string;
      readonly sourceFile?: string;
      readonly target: AspectPolicyTarget;
    };

export interface AspectPolicyMatchCandidate {
  readonly target: AspectPolicyTarget;
  readonly moduleName: string;
  readonly moduleTags: readonly string[];
  readonly operationName: string;
  readonly classImplements?: readonly string[];
  readonly classExtends?: readonly string[];
  readonly httpMethod?: RouteNode["method"];
  readonly routePath?: string;
  readonly effectiveAuth?: RouteAuth;
  readonly transactional?: boolean;
  readonly streaming?: boolean;
}

export function matchAspectWildcardPattern(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return pattern === value;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`).test(value);
}


export function matchesAspectPolicy(
  policy: AspectPolicyConfig,
  candidate: AspectPolicyMatchCandidate,
): boolean {
  if (policy.target !== candidate.target) return false;
  const match = policy.match;
  if (!match) return true;
  const useGlob = match.matchMode === "glob";
  if (
    match.modules !== undefined
    && !(useGlob
      ? match.modules.some((pat) => matchAspectWildcardPattern(pat, candidate.moduleName))
      : match.modules.includes(candidate.moduleName))
  ) {
    return false;
  }
  if (match.excludeModules !== undefined) {
    const excluded = useGlob
      ? match.excludeModules.some((pat) => matchAspectWildcardPattern(pat, candidate.moduleName))
      : match.excludeModules.includes(candidate.moduleName);
    if (excluded) return false;
  }
  if (
    match.tags !== undefined
    && !(useGlob
      ? match.tags.some((pat) => candidate.moduleTags.some((tag) => matchAspectWildcardPattern(pat, tag)))
      : match.tags.some((tag) => candidate.moduleTags.includes(tag)))
  ) {
    return false;
  }
  if (
    match.excludeTags !== undefined
    && (useGlob
      ? match.excludeTags.some((pat) => candidate.moduleTags.some((tag) => matchAspectWildcardPattern(pat, tag)))
      : match.excludeTags.some((tag) => candidate.moduleTags.includes(tag)))
  ) {
    return false;
  }
  if (
    match.operations !== undefined
    && !(useGlob
      ? match.operations.some((pat) => matchAspectWildcardPattern(pat, candidate.operationName))
      : match.operations.includes(candidate.operationName))
  ) {
    return false;
  }
  if (
    match.excludeOperations !== undefined
    && (useGlob
      ? match.excludeOperations.some((pat) => matchAspectWildcardPattern(pat, candidate.operationName))
      : match.excludeOperations.includes(candidate.operationName))
  ) {
    return false;
  }
  if (
    match.operationPrefixes !== undefined
    && !match.operationPrefixes.some((prefix) => candidate.operationName.startsWith(prefix))
  ) {
    return false;
  }
  if (match.implements !== undefined) {
    const impls = candidate.classImplements ?? [];
    const matchedImpl = useGlob
      ? match.implements.some((pat) => impls.some((iface) => matchAspectWildcardPattern(pat, iface)))
      : match.implements.some((iface) => impls.includes(iface));
    if (!matchedImpl) return false;
  }
  if (match.extendsClasses !== undefined) {
    const bases = candidate.classExtends ?? [];
    const matchedBase = useGlob
      ? match.extendsClasses.some((pat) => bases.some((base) => matchAspectWildcardPattern(pat, base)))
      : match.extendsClasses.some((base) => bases.includes(base));
    if (!matchedBase) return false;
  }
  if (match.httpMethods !== undefined) {
    if (candidate.target !== "route" || !candidate.httpMethod || !match.httpMethods.includes(candidate.httpMethod)) {
      return false;
    }
  }
  if (match.pathPrefixes !== undefined) {
    if (candidate.target !== "route" || candidate.routePath === undefined) {
      return false;
    }
    const routePath = candidate.routePath;
    const matchesPathPrefix = match.pathPrefixes.some((rawPrefix) => {
      const trimmed = rawPrefix.trim();
      if (!trimmed) return false;
      const norm = trimmed === "/"
        ? "/"
        : (trimmed.startsWith("/") ? trimmed : `/${trimmed}`).replace(/\/+$/, "");
      return norm === "/" || routePath === norm || routePath.startsWith(`${norm}/`);
    });
    if (!matchesPathPrefix) return false;
  }
  if (match.auth !== undefined) {
    if (candidate.target !== "route" || !candidate.effectiveAuth || !match.auth.includes(candidate.effectiveAuth)) {
      return false;
    }
  }
  if (match.transactional !== undefined && (candidate.transactional === true) !== match.transactional) {
    return false;
  }
  if (match.streaming !== undefined && (candidate.streaming === true) !== match.streaming) {
    return false;
  }
  return true;
}

async function resolveSpecToAspectRef(
  spec: StaticAspectRefSpec,
  origin: AspectConfigOrigin,
  rootDir: string,
  metaCache: AspectMetadataCache,
  diagnostics: Diagnostic[],
): Promise<AspectRefNode | undefined> {
  const invalidRefMeta = COMPILER_DIAGNOSTIC_CODES["invalid-aspect-reference"];
  const isOwnModuleFabric = origin.kind === "policy" && Boolean(origin.fabricId?.startsWith("module:"));
  const isTransitiveModuleFabric =
    origin.kind === "policy" && Boolean(origin.fabricId?.startsWith("transitive-module:"));
  const isControllerFabric =
    origin.kind === "policy" && Boolean(origin.fabricId?.startsWith("controller:"));
  const isAnyModuleFabric = isOwnModuleFabric || isTransitiveModuleFabric || isControllerFabric;
  const originDiagFile = origin.kind === "policy" && origin.sourceFile ? origin.sourceFile : "supacloud.config.ts";
  const label = origin.kind === "default"
    ? `defaultAspects.${origin.boundary}`
    : isOwnModuleFabric
      ? `module "${origin.fabricId!.slice("module:".length)}" fabric policy "${origin.policyId}" (${origin.target})`
      : isTransitiveModuleFabric
        ? `transitive module "${origin.fabricId!.slice("transitive-module:".length)}" fabric policy "${origin.policyId}" (${origin.target})`
        : isControllerFabric
          ? `controller "${origin.fabricId!.slice("controller:".length)}" fabric policy "${origin.policyId}" (${origin.target})`
          : origin.fabricId
            ? `fabrics "${origin.fabricId}" policy "${origin.policyId}" (${origin.target})`
            : `aspectPolicies "${origin.policyId}" (${origin.target})`;
  const provenance: Pick<AspectRefNode, "binding" | "declaredBy" | "policyId" | "fabricId"> =
    origin.kind === "default"
      ? { binding: "default", declaredBy: "defaultAspects" }
      : isOwnModuleFabric
        ? {
            binding: "policy",
            declaredBy: "moduleFabric",
            policyId: origin.policyId,
            fabricId: origin.fabricId!,
          }
        : isTransitiveModuleFabric
          ? {
              binding: "policy",
              declaredBy: "transitiveModuleFabric",
              policyId: origin.policyId,
              fabricId: origin.fabricId!,
            }
          : isControllerFabric
            ? {
                binding: "policy",
                declaredBy: "controllerFabric",
                policyId: origin.policyId,
                fabricId: origin.fabricId!,
              }
            : origin.fabricId
              ? {
                  binding: "policy",
                  declaredBy: "fabrics",
                  policyId: origin.policyId,
                  fabricId: origin.fabricId,
                }
              : {
                  binding: "policy",
                  declaredBy: "aspectPolicies",
                  policyId: origin.policyId,
                };

  const name = spec.name.trim();
  const from = spec.from.trim();
  if (!name || !from) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: invalidRefMeta?.code ?? "SC4011",
      ...(invalidRefMeta ? { docsUrl: invalidRefMeta.docsUrl } : {}),
      file: originDiagFile,
      message: `${label} entry requires non-empty static name and from specifier.`,
      suggestion: "Specify { name: \"otelAspect\", from: \"./src/aspects/otel.ts\" }.",
    });
    return undefined;
  }

  const effectiveArgs =
    spec.args !== undefined
      ? [...spec.args]
      : (!isLocalAspectSpecifier(from) && from.startsWith("@supacloud/app") && OPTIONAL_ARG_BUILTIN_ASPECT_FACTORIES.has(name)
          ? []
          : undefined);
  const factoryArgsField = effectiveArgs !== undefined ? { factoryArgs: effectiveArgs } : {};
  const expression = effectiveArgs !== undefined
    ? `${name}(${effectiveArgs.map((arg) => JSON.stringify(arg)).join(", ")})`
    : name;

  const projectRoot = dirname(rootDir);
  if (!isLocalAspectSpecifier(from)) {
    const meta = await getCachedIntrinsicMetadata(
      projectRoot,
      rootDir,
      from,
      name,
      metaCache,
      undefined,
      effectiveArgs,
    );
    return mergeAspectIntrinsicMetadata(
      {
        name,
        expression,
        importModule: from,
        ...factoryArgsField,
        ...provenance,
      },
      meta,
    );
  }

  const relativeBaseDir =
    origin.kind === "policy" && origin.sourceFile
      ? dirname(resolve(rootDir, origin.sourceFile))
      : undefined;
  const resolved = resolveExistingLocalFile(projectRoot, rootDir, from, relativeBaseDir);
  if (!resolved) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: invalidRefMeta?.code ?? "SC4011",
      ...(invalidRefMeta ? { docsUrl: invalidRefMeta.docsUrl } : {}),
      file: originDiagFile,
      message: `${label} aspect "${name}" module "${from}" does not exist inside project root.`,
      suggestion: origin.kind === "default"
        ? "Check the file path in supacloud.config.ts defaultAspects."
        : isAnyModuleFabric
          ? `Check the file path for ${label}.`
          : `Check the file path for ${label} in supacloud.config.ts.`,
    });
    return undefined;
  }

  const exported = await fileExportsSymbol(resolved, name);
  if (!exported) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: invalidRefMeta?.code ?? "SC4011",
      ...(invalidRefMeta ? { docsUrl: invalidRefMeta.docsUrl } : {}),
      file: origin.kind === "policy"
        ? originDiagFile
        : relative(rootDir, resolved).split(sep).join("/"),
      message: `${label} module "${from}" does not export static aspect "${name}".`,
      suggestion: `Export \`${name}\` from "${from}" or update ${label}.`,
    });
    return undefined;
  }

  const relToRoot = relative(rootDir, resolved).split(sep).join("/");
  const relToProject = `./${relative(projectRoot, resolved).split(sep).join("/")}`;
  const meta = await getCachedIntrinsicMetadata(
    projectRoot,
    rootDir,
    relToProject,
    name,
    metaCache,
    undefined,
    spec.args,
  );
  return mergeAspectIntrinsicMetadata(
    {
      name,
      expression,
      file: relToRoot,
      importPath: relToRoot.replace(/\.(ts|tsx|js|mts|cts)$/, ""),
      ...factoryArgsField,
      ...provenance,
    },
    meta,
  );
}

async function resolvePrerequisiteSpecToAspectRef(
  spec: StaticAspectRefSpec,
  parent: AspectRefNode,
  projectRoot: string,
  rootDir: string,
  metaCache: AspectMetadataCache,
  diagnostics: Diagnostic[],
  ownerLabel: string,
  fallbackFile: string,
): Promise<AspectRefNode | undefined> {
  const invalidRefMeta = COMPILER_DIAGNOSTIC_CODES["invalid-aspect-reference"];
  const name = spec.name.trim();
  const from = spec.from.trim();
  const diagFile =
    parent.binding === "explicit"
    || parent.declaredBy === "moduleFabric"
    || parent.declaredBy === "transitiveModuleFabric"
      ? (parent.file ?? fallbackFile)
      : "supacloud.config.ts";
  if (!name || !from) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: invalidRefMeta?.code ?? "SC4011",
      ...(invalidRefMeta ? { docsUrl: invalidRefMeta.docsUrl } : {}),
      file: diagFile,
      message: `Prerequisite aspect required by "${parent.name}" on ${ownerLabel} must declare non-empty static name and from specifier.`,
      suggestion: "Specify { name: \"traceAspect\", from: \"./trace.aspect\" }.",
    });
    return undefined;
  }

  const inheritedProvenance: Pick<AspectRefNode, "binding" | "declaredBy" | "policyId" | "fabricId" | "requiredBy"> = {
    ...(parent.binding !== undefined ? { binding: parent.binding } : { binding: "explicit" }),
    ...(parent.declaredBy !== undefined ? { declaredBy: parent.declaredBy } : {}),
    ...(parent.policyId !== undefined ? { policyId: parent.policyId } : {}),
    ...(parent.fabricId !== undefined ? { fabricId: parent.fabricId } : {}),
    requiredBy: parent.name,
  };
  const effectiveReqArgs =
    spec.args !== undefined
      ? [...spec.args]
      : (!isLocalAspectSpecifier(from) && from.startsWith("@supacloud/app") && OPTIONAL_ARG_BUILTIN_ASPECT_FACTORIES.has(name)
          ? []
          : undefined);
  const factoryArgsField = effectiveReqArgs !== undefined ? { factoryArgs: effectiveReqArgs } : {};
  const expression = effectiveReqArgs !== undefined
    ? `${name}(${effectiveReqArgs.map((arg) => JSON.stringify(arg)).join(", ")})`
    : name;

  if (!isLocalAspectSpecifier(from)) {
    const meta = await getCachedIntrinsicMetadata(
      projectRoot,
      rootDir,
      from,
      name,
      metaCache,
      undefined,
      effectiveReqArgs,
    );
    return mergeAspectIntrinsicMetadata(
      {
        name,
        expression,
        importModule: from,
        ...factoryArgsField,
        ...inheritedProvenance,
      },
      meta,
    );
  }

  const parentDir = parent.file
    ? dirname(resolve(rootDir, parent.file))
    : parent.importPath
      ? dirname(resolve(rootDir, `${parent.importPath}.ts`))
      : undefined;
  const resolved = resolveExistingLocalFile(projectRoot, rootDir, from, parentDir);
  if (!resolved) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: invalidRefMeta?.code ?? "SC4011",
      ...(invalidRefMeta ? { docsUrl: invalidRefMeta.docsUrl } : {}),
      file: diagFile,
      message: `Prerequisite aspect "${name}" required by "${parent.name}" on ${ownerLabel} could not resolve module "${from}".`,
      suggestion: `Check the "requires" path "${from}" declared for aspect "${parent.name}".`,
    });
    return undefined;
  }

  const exported = await fileExportsSymbol(resolved, name);
  if (!exported) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: invalidRefMeta?.code ?? "SC4011",
      ...(invalidRefMeta ? { docsUrl: invalidRefMeta.docsUrl } : {}),
      file: diagFile,
      message: `Prerequisite module "${from}" required by "${parent.name}" on ${ownerLabel} does not export static aspect "${name}".`,
      suggestion: `Export \`${name}\` from "${from}" or update the "requires" specification on "${parent.name}".`,
    });
    return undefined;
  }

  const relToRoot = relative(rootDir, resolved).split(sep).join("/");
  const relToProject = `./${relative(projectRoot, resolved).split(sep).join("/")}`;
  const meta = await getCachedIntrinsicMetadata(
    projectRoot,
    rootDir,
    relToProject,
    name,
    metaCache,
    undefined,
    spec.args,
  );
  return mergeAspectIntrinsicMetadata(
    {
      name,
      expression,
      file: relToRoot,
      importPath: relToRoot.replace(/\.(ts|tsx|js|mts|cts)$/, ""),
      ...factoryArgsField,
      ...inheritedProvenance,
    },
    meta,
  );
}

/**
 * Transitively expands `requires` prerequisite child aspects (Metalama `IAspect.AddAspect`
 * equivalent), deduplicating by aspect name, honoring `skipSet`, and placing prerequisites
 * ahead of their parent so Kahn's min-index topological sort runs prerequisites outermost-first.
 */
function effectiveRoleOfAspectRef(ref: Pick<AspectRefNode, "name" | "role">): string | undefined {
  return ref.role ?? BUILTIN_ASPECT_INTRINSIC_META[ref.name]?.role;
}

async function expandAspectPrerequisites(
  seedAspects: readonly AspectRefNode[],
  skipSet: ReadonlySet<string>,
  policyByAspect: ReadonlyMap<string, AspectPolicyConfig>,
  aspectRules: AspectRulesMap | undefined,
  projectRoot: string,
  rootDir: string,
  metaCache: AspectMetadataCache,
  diagnostics: Diagnostic[],
  ownerLabel: string,
  fallbackFile: string,
  skipRoles?: ReadonlySet<string>,
): Promise<AspectRefNode[]> {
  const hasAnyRequires = seedAspects.some((ref) =>
    (ref.intrinsicRequires?.length ?? 0) > 0
    || (aspectRules?.[ref.name]?.requires?.length ?? 0) > 0
    || (policyByAspect.get(ref.name)?.requires?.length ?? 0) > 0,
  );
  if (!hasAnyRequires) return [...seedAspects];

  const existingSeedByName = new Map<string, AspectRefNode>();
  for (const seed of seedAspects) {
    if (!existingSeedByName.has(seed.name)) {
      existingSeedByName.set(seed.name, seed);
    }
  }

  const emittedNames = new Set<string>();
  const expandingNames = new Set<string>();
  const result: AspectRefNode[] = [];
  const isNodeRoleSkipped = (candidate: AspectRefNode): boolean => {
    if (!skipRoles || skipRoles.size === 0) return false;
    const role = effectiveRoleOfAspectRef(candidate);
    return role !== undefined && skipRoles.has(role);
  };

  const emitWithPrereqs = async (node: AspectRefNode): Promise<void> => {
    if (emittedNames.has(node.name) || skipSet.has(node.name) || expandingNames.has(node.name)) {
      return;
    }
    expandingNames.add(node.name);
    const reqSpecs: readonly StaticAspectRefSpec[] = [
      ...(node.intrinsicRequires ?? []),
      ...(aspectRules?.[node.name]?.requires ?? []),
      ...(policyByAspect.get(node.name)?.requires ?? []),
    ];
    for (const reqSpec of reqSpecs) {
      const reqName = reqSpec.name.trim();
      if (!reqName || skipSet.has(reqName) || emittedNames.has(reqName) || expandingNames.has(reqName)) {
        continue;
      }
      const existing = existingSeedByName.get(reqName);
      if (existing) {
        if (!isNodeRoleSkipped(existing)) {
          await emitWithPrereqs(existing);
        }
      } else {
        const resolved = await resolvePrerequisiteSpecToAspectRef(
          reqSpec,
          node,
          projectRoot,
          rootDir,
          metaCache,
          diagnostics,
          ownerLabel,
          fallbackFile,
        );
        if (resolved && !isNodeRoleSkipped(resolved)) {
          await emitWithPrereqs(resolved);
        }
      }
    }
    expandingNames.delete(node.name);
    if (!emittedNames.has(node.name)) {
      emittedNames.add(node.name);
      result.push(node);
    }
  };

  for (const seed of seedAspects) {
    await emitWithPrereqs(seed);
  }
  return result;
}

interface ResolvedPolicyEntry {
  readonly policy: AspectPolicyConfig;
  readonly ref: AspectRefNode;
}

type AspectTargetEligibilityContext =
  | {
      readonly kind: "route";
      readonly moduleName: string;
      readonly moduleTags: readonly string[];
      readonly method: RouteNode["method"];
      readonly auth?: RouteAuth;
      readonly effectiveAuth: RouteAuth;
      readonly streaming: boolean;
      readonly idempotencyRequired: boolean;
      readonly insideTransaction: boolean;
    }
  | {
      readonly kind: "command";
      readonly moduleName: string;
      readonly moduleTags: readonly string[];
      readonly idempotencyRequired: boolean;
      readonly insideTransaction: boolean;
    }
  | {
      readonly kind: "job";
      readonly moduleName: string;
      readonly moduleTags: readonly string[];
      readonly idempotencyRequired: boolean;
      readonly insideTransaction: boolean;
    };

interface AspectTargetContractContext {
  readonly kind: "route" | "command" | "job";
  readonly moduleName: string;
  readonly moduleTags: readonly string[];
  readonly hasErrorMappings: boolean;
  readonly hasInputSchema: boolean;
  readonly hasResponseSchema: boolean;
  readonly hasAudit: boolean;
  readonly idempotencyRequired: boolean;
  readonly insideTransaction: boolean;
  readonly isPublicAuth: boolean;
  readonly hasCacheTags: boolean;
}

function evaluateSingleEligibilityFailure(
  aspectName: string,
  rule: AspectEligibilityConfig,
  targetCtx: AspectTargetEligibilityContext,
  ownerLabel: string,
): { readonly reason: string; readonly suggestion: string } | undefined {
  if (rule.allowedTargets && rule.allowedTargets.length > 0 && !rule.allowedTargets.includes(targetCtx.kind)) {
    return {
      reason: `allowedTargets restricts "${aspectName}" to [${rule.allowedTargets.join(", ")}] boundaries.`,
      suggestion: `Remove "${aspectName}" from ${ownerLabel} or narrow the policy/fabric selector to [${rule.allowedTargets.join(", ")}].`,
    };
  }

  if (rule.httpMethods && rule.httpMethods.length > 0) {
    if (targetCtx.kind !== "route") {
      if (!rule.allowedTargets || !rule.allowedTargets.includes(targetCtx.kind)) {
        return {
          reason: `httpMethods [${rule.httpMethods.join(", ")}] only permits HTTP route boundaries.`,
          suggestion: `Target "route" instead of "${targetCtx.kind}", or remove httpMethods from "${aspectName}" eligibility.`,
        };
      }
    } else if (!rule.httpMethods.includes(targetCtx.method)) {
      return {
        reason: `HTTP method ${targetCtx.method} is not in allowed httpMethods [${rule.httpMethods.join(", ")}].`,
        suggestion: `Restrict match.operations to ${rule.httpMethods.join("/")} routes or skip "${aspectName}" on ${ownerLabel}.`,
      };
    }
  }

  if (rule.forbidStreaming === true && targetCtx.kind === "route" && targetCtx.streaming) {
    return {
      reason: `forbidStreaming forbids weaving "${aspectName}" onto streaming (@Sse / @Ndjson / stream) route boundaries.`,
      suggestion: `Remove "${aspectName}" from ${ownerLabel}, exclude streaming routes, or set ifEligible: true on the weave policy.`,
    };
  }

  if (rule.readOnlyOnly === true) {
    const isReadOnlyRoute =
      targetCtx.kind === "route"
      && (targetCtx.method === "GET" || targetCtx.method === "HEAD" || targetCtx.method === "OPTIONS")
      && !targetCtx.insideTransaction;
    if (!isReadOnlyRoute) {
      return {
        reason: `readOnlyOnly forbids weaving "${aspectName}" onto mutating or non-GET/HEAD boundaries.`,
        suggestion: `Apply "${aspectName}" only to read-only GET/HEAD routes without transactional command bindings.`,
      };
    }
  }

  if (rule.forbidInsideTransaction === true && targetCtx.insideTransaction) {
    return {
      reason: `forbidInsideTransaction forbids weaving "${aspectName}" inside a database transaction (transaction: "required").`,
      suggestion: `Move "${aspectName}" outside transactional @Command boundaries (e.g. to an outer non-transactional route or external command with transaction: "none").`,
    };
  }

  if (rule.requireIdempotency === true && !targetCtx.idempotencyRequired) {
    return {
      reason: `requireIdempotency requires idempotency: "required" on the target operation.`,
      suggestion: `Declare idempotency: "required" on ${ownerLabel} before weaving "${aspectName}".`,
    };
  }

  if (rule.requireAuth === true && targetCtx.kind === "route" && (targetCtx.auth === "public" || targetCtx.effectiveAuth === "public")) {
    return {
      reason: `requireAuth forbids weaving "${aspectName}" onto an unauthenticated auth: "public" route.`,
      suggestion: `Require authentication/permission on ${ownerLabel} or narrow the aspect selector to exclude public routes.`,
    };
  }

  if (rule.allowedAuth && rule.allowedAuth.length > 0 && targetCtx.kind === "route" && !rule.allowedAuth.includes(targetCtx.effectiveAuth)) {
    return {
      reason: `effective auth "${targetCtx.effectiveAuth}" is not in allowedAuth [${rule.allowedAuth.join(", ")}].`,
      suggestion: `Align ${ownerLabel} auth with [${rule.allowedAuth.join(", ")}] or narrow the aspect selector.`,
    };
  }

  if (rule.requireModuleTags && rule.requireModuleTags.length > 0) {
    const missing = rule.requireModuleTags.filter((tag) => !targetCtx.moduleTags.includes(tag));
    if (missing.length > 0) {
      return {
        reason: `enclosing module "${targetCtx.moduleName}" is missing required tag(s) [${missing.join(", ")}].`,
        suggestion: `Add tags [${rule.requireModuleTags.join(", ")}] to @Module("${targetCtx.moduleName}") or narrow the aspect selector.`,
      };
    }
  }

  if (rule.forbidModuleTags && rule.forbidModuleTags.length > 0) {
    const hit = rule.forbidModuleTags.find((tag) => targetCtx.moduleTags.includes(tag));
    if (hit !== undefined) {
      return {
        reason: `enclosing module "${targetCtx.moduleName}" carries forbidden tag "${hit}".`,
        suggestion: `Exclude modules tagged "${hit}" from "${aspectName}" or remove the aspect from ${ownerLabel}.`,
      };
    }
  }

  return undefined;
}

function isPolicyEntryEligibleForTarget(
  entry: ResolvedPolicyEntry,
  aspectRules: AspectRulesMap | undefined,
  targetCtx: AspectTargetEligibilityContext,
  ownerLabel: string,
): boolean {
  const rules: readonly (AspectEligibilityConfig | undefined)[] = [
    entry.ref.intrinsicEligibility,
    aspectRules?.[entry.ref.name]?.eligibility,
    entry.policy.eligibility,
  ];
  for (const rule of rules) {
    if (rule && evaluateSingleEligibilityFailure(entry.ref.name, rule, targetCtx, ownerLabel) !== undefined) {
      return false;
    }
  }
  return true;
}

function checkSingleEligibilityRule(
  aspectName: string,
  rule: AspectEligibilityConfig,
  targetCtx: AspectTargetEligibilityContext,
  ownerLabel: string,
  file: string,
  diagnostics: Diagnostic[],
  explicitFix?: DiagnosticFix,
): void {
  const failure = evaluateSingleEligibilityFailure(aspectName, rule, targetCtx, ownerLabel);
  if (!failure) return;
  const ineligibleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-ineligible-target"];
  diagnostics.push({
    severity: "error",
    code: "aspect-ineligible-target",
    errorCode: ineligibleMeta?.code ?? "SC4035",
    ...(ineligibleMeta ? { docsUrl: ineligibleMeta.docsUrl } : {}),
    file,
    message: `Aspect "${aspectName}" is ineligible for ${ownerLabel}: ${failure.reason}`,
    suggestion: failure.suggestion,
    ...(explicitFix ? { fix: explicitFix } : {}),
  });
}

function checkSingleTargetContractRule(
  aspectName: string,
  contract: AspectTargetContractConfig,
  contractCtx: AspectTargetContractContext,
  ownerLabel: string,
  file: string,
  diagnostics: Diagnostic[],
): void {
  const contractMeta = COMPILER_DIAGNOSTIC_CODES["aspect-target-contract-violation"];
  const suffix = contract.message ? ` (${contract.message})` : "";
  const report = (reason: string, suggestion: string) => {
    diagnostics.push({
      severity: "error",
      code: "aspect-target-contract-violation",
      errorCode: contractMeta?.code ?? "SC4036",
      ...(contractMeta ? { docsUrl: contractMeta.docsUrl } : {}),
      file,
      message: `Aspect "${aspectName}" target contract violation on ${ownerLabel}: ${reason}${suffix}`,
      suggestion,
    });
  };

  if (contract.requireErrorMappings === true && !contractCtx.hasErrorMappings) {
    report(
      `requireErrorMappings requires explicit Effect error mappings (effect.errors) on ${ownerLabel}.`,
      contractCtx.kind === "route"
        ? `Add non-empty effect: { errors: [...] } to ${ownerLabel}, or remove "${aspectName}".`
        : `Apply "${aspectName}" only to HTTP route boundaries that declare effect.errors.`,
    );
    return;
  }

  if (contract.requireInputSchema === true && !contractCtx.hasInputSchema) {
    report(
      `requireInputSchema requires a concrete non-opaque input schema on ${ownerLabel}.`,
      contractCtx.kind === "route"
        ? `Declare body / params / query schema on ${ownerLabel} before weaving "${aspectName}".`
        : `Declare an input TypeBox schema on ${ownerLabel} before weaving "${aspectName}".`,
    );
    return;
  }

  if (contract.requireResponseSchema === true && !contractCtx.hasResponseSchema) {
    report(
      `requireResponseSchema requires a concrete non-opaque output/response schema on ${ownerLabel}.`,
      contractCtx.kind === "route"
        ? `Declare response / responses / sse / ndjson schema on ${ownerLabel} before weaving "${aspectName}".`
        : contractCtx.kind === "job"
          ? `Declare an output TypeBox schema on @Job(${ownerLabel}) before weaving "${aspectName}".`
          : `Apply "${aspectName}" only to route or job boundaries with concrete output schemas.`,
    );
    return;
  }

  if (contract.requireAudit === true && !contractCtx.hasAudit) {
    report(
      `requireAudit requires a non-empty audit action declaration on ${ownerLabel}.`,
      contractCtx.kind === "command"
        ? `Add audit: "${contractCtx.moduleName}.<action>" to @Command on ${ownerLabel}.`
        : `Bind ${ownerLabel} to an audited @Command / feature transition, or remove "${aspectName}".`,
    );
    return;
  }

  if (contract.requireIdempotency === true && !contractCtx.idempotencyRequired) {
    report(
      `requireIdempotency requires idempotency: "required" on ${ownerLabel}.`,
      `Declare idempotency: "required" on ${ownerLabel} before weaving "${aspectName}".`,
    );
    return;
  }

  if (contract.requireTransaction === true && !contractCtx.insideTransaction) {
    report(
      `requireTransaction requires transaction: "required" on ${ownerLabel}.`,
      `Declare transaction: "required" on ${ownerLabel} (or bind a transactional @Command) before weaving "${aspectName}".`,
    );
    return;
  }

  if (contract.requireModuleTags && contract.requireModuleTags.length > 0) {
    const missingTags = contract.requireModuleTags.filter((tag) => !contractCtx.moduleTags.includes(tag));
    if (missingTags.length > 0) {
      report(
        `enclosing module "${contractCtx.moduleName}" is missing required tag(s) [${missingTags.join(", ")}].`,
        `Add tags: [${contract.requireModuleTags.map((t) => JSON.stringify(t)).join(", ")}] to @Module("${contractCtx.moduleName}") or remove "${aspectName}" from ${ownerLabel}.`,
      );
      return;
    }
  }

  if (contract.forbidPublicAuth === true && contractCtx.isPublicAuth) {
    report(
      `forbidPublicAuth forbids weaving "${aspectName}" onto an auth: "public" route.`,
      `Require authentication or a permission token on ${ownerLabel}, or exclude public routes from "${aspectName}".`,
    );
    return;
  }

  if (contract.requireCacheTags === true && !contractCtx.hasCacheTags) {
    report(
      `requireCacheTags requires cache tags (tags / invalidateTags) on ${ownerLabel}.`,
      `Declare tags (for read routes) or invalidateTags (for mutations) on ${ownerLabel} before weaving "${aspectName}".`,
    );
  }
}

function extractCycleChain(
  remainingIndices: readonly number[],
  edges: ReadonlyMap<number, ReadonlySet<number>>,
  names: readonly string[],
): string {
  const remainingSet = new Set(remainingIndices);
  const start = remainingIndices[0]!;
  const visitedPos = new Map<number, number>();
  const path: number[] = [];
  let current: number | undefined = start;

  while (current !== undefined) {
    const prevIdx = visitedPos.get(current);
    if (prevIdx !== undefined) {
      const cycleSlice = [...path.slice(prevIdx), current];
      return cycleSlice.map((idx) => names[idx]!).join(" -> ");
    }
    visitedPos.set(current, path.length);
    path.push(current);
    const nextCandidates = [...(edges.get(current) ?? [])]
      .filter((n) => remainingSet.has(n))
      .sort((a, b) => a - b);
    current = nextCandidates[0];
  }

  return remainingIndices.map((idx) => names[idx]!).join(" -> ");
}

/**
 * Deterministic Kahn topological sort preserving natural tier/declaration priority
 * (`default -> policy/fabric -> explicit`) via min-index selection whenever multiple
 * aspects have zero remaining predecessors.
 */
function sortAspectsTopologically(
  combined: readonly AspectRefNode[],
  policyOrderByAspect: ReadonlyMap<string, AspectOrderConfig>,
  aspectRules: AspectRulesMap | undefined,
  ownerLabel: string,
  fallbackFile: string,
  diagnostics: Diagnostic[],
  policyByAspect?: ReadonlyMap<string, AspectPolicyConfig>,
): AspectRefNode[] {
  if (combined.length <= 1) {
    if (combined.length === 1) {
      const only = combined[0]!;
      const intrinsicOrder = only.intrinsicOrder;
      const globalOrder = aspectRules?.[only.name];
      const polOrder = policyOrderByAspect.get(only.name);
      const selfLoop =
        (intrinsicOrder?.before?.includes(only.name) ?? false)
        || (intrinsicOrder?.after?.includes(only.name) ?? false)
        || (globalOrder?.before?.includes(only.name) ?? false)
        || (globalOrder?.after?.includes(only.name) ?? false)
        || (polOrder?.before?.includes(only.name) ?? false)
        || (polOrder?.after?.includes(only.name) ?? false);
      if (selfLoop) {
        const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
        const diagFile = (intrinsicOrder?.before?.includes(only.name) || intrinsicOrder?.after?.includes(only.name))
          ? (only.file ?? fallbackFile)
          : "supacloud.config.ts";
        diagnostics.push({
          severity: "error",
          code: "aspect-order-cycle",
          errorCode: cycleMeta?.code ?? "SC4034",
          ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
          file: diagFile,
          message: `Aspect topological ordering cycle detected on ${ownerLabel}: ${only.name} -> ${only.name}.`,
          suggestion: `Remove self-referential before/after constraint on "${only.name}".`,
        });
      }
    }
    return [...combined];
  }

  // Skip topological sort if SC4033 duplicate policy aspects share the same name on this target
  const indexByName = new Map<string, number>();
  for (let i = 0; i < combined.length; i += 1) {
    const name = combined[i]!.name;
    if (indexByName.has(name)) {
      return [...combined];
    }
    indexByName.set(name, i);
  }

  const edges = new Map<number, Set<number>>();
  const inDegree = new Array<number>(combined.length).fill(0);
  let hasAnyEdge = false;
  let selfCycleName: string | undefined;

  const addDirectedEdge = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx) {
      selfCycleName ??= combined[fromIdx]!.name;
      return;
    }
    let set = edges.get(fromIdx);
    if (!set) {
      set = new Set<number>();
      edges.set(fromIdx, set);
    }
    if (!set.has(toIdx)) {
      set.add(toIdx);
      inDegree[toIdx]! += 1;
      hasAnyEdge = true;
    }
  };

  const effectiveRoleAt = (idx: number): string | undefined => {
    const ref = combined[idx]!;
    return ref.role ?? BUILTIN_ASPECT_INTRINSIC_META[ref.name]?.role;
  };
  const hasBeforeStar = new Set<number>();
  const hasAfterStar = new Set<number>();
  for (let i = 0; i < combined.length; i += 1) {
    const ref = combined[i]!;
    const srcs: readonly (AspectOrderConfig | undefined)[] = [
      ref.intrinsicOrder,
      aspectRules?.[ref.name],
      policyOrderByAspect.get(ref.name),
    ];
    for (const src of srcs) {
      if (src?.before?.includes("*")) hasBeforeStar.add(i);
      if (src?.after?.includes("*")) hasAfterStar.add(i);
    }
  }

  for (let i = 0; i < combined.length; i += 1) {
    const ref = combined[i]!;
    const name = ref.name;
    const sources: readonly (AspectOrderConfig | undefined)[] = [
      ref.intrinsicOrder,
      aspectRules?.[name],
      policyOrderByAspect.get(name),
    ];
    for (const src of sources) {
      if (!src) continue;
      for (const targetBefore of src.before ?? []) {
        if (targetBefore === "*") {
          for (let j = 0; j < combined.length; j += 1) {
            if (j !== i && !hasBeforeStar.has(j)) addDirectedEdge(i, j);
          }
        } else if (targetBefore.startsWith("role:")) {
          const wantRole = targetBefore.slice(5);
          for (let j = 0; j < combined.length; j += 1) {
            if (j !== i && effectiveRoleAt(j) === wantRole) addDirectedEdge(i, j);
          }
        } else {
          const j = indexByName.get(targetBefore);
          if (j !== undefined) addDirectedEdge(i, j);
        }
      }
      for (const targetAfter of src.after ?? []) {
        if (targetAfter === "*") {
          for (let j = 0; j < combined.length; j += 1) {
            if (j !== i && !hasAfterStar.has(j)) addDirectedEdge(j, i);
          }
        } else if (targetAfter.startsWith("role:")) {
          const wantRole = targetAfter.slice(5);
          for (let j = 0; j < combined.length; j += 1) {
            if (j !== i && effectiveRoleAt(j) === wantRole) addDirectedEdge(j, i);
          }
        } else {
          const j = indexByName.get(targetAfter);
          if (j !== undefined) addDirectedEdge(j, i);
        }
      }
    }
  }

  if (selfCycleName !== undefined) {
    const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
    diagnostics.push({
      severity: "error",
      code: "aspect-order-cycle",
      errorCode: cycleMeta?.code ?? "SC4034",
      ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
      file: fallbackFile,
      message: `Aspect topological ordering cycle detected on ${ownerLabel}: ${selfCycleName} -> ${selfCycleName}.`,
      suggestion: `Remove self-referential before/after constraint on "${selfCycleName}".`,
    });
    return [...combined];
  }

  if (!hasAnyEdge) {
    return [...combined];
  }

  // Preserve prerequisite-before-parent ordering across Kahn redistribution unless explicitly overridden
  const canReach = (startIdx: number, goalIdx: number): boolean => {
    const seen = new Set<number>([startIdx]);
    const queue = [startIdx];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const nxt of edges.get(cur) ?? []) {
        if (nxt === goalIdx) return true;
        if (!seen.has(nxt)) {
          seen.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return false;
  };

  for (let i = 0; i < combined.length; i += 1) {
    const ref = combined[i]!;
    if (ref.requiredBy !== undefined) {
      const parentIdx = indexByName.get(ref.requiredBy);
      if (parentIdx !== undefined && parentIdx !== i && !canReach(parentIdx, i)) {
        addDirectedEdge(i, parentIdx);
      }
    }
    const reqSpecs: readonly StaticAspectRefSpec[] = [
      ...(ref.intrinsicRequires ?? []),
      ...(aspectRules?.[ref.name]?.requires ?? []),
      ...(policyByAspect?.get(ref.name)?.requires ?? []),
    ];
    for (const req of reqSpecs) {
      const reqIdx = indexByName.get(req.name.trim());
      if (reqIdx !== undefined && reqIdx !== i && !canReach(i, reqIdx)) {
        addDirectedEdge(reqIdx, i);
      }
    }
  }

  const ready: number[] = [];
  for (let i = 0; i < combined.length; i += 1) {
    if (inDegree[i] === 0) ready.push(i);
  }

  const sortedIndices: number[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => a - b);
    const current = ready.shift()!;
    sortedIndices.push(current);
    for (const neighbor of edges.get(current) ?? []) {
      inDegree[neighbor]! -= 1;
      if (inDegree[neighbor] === 0) {
        ready.push(neighbor);
      }
    }
  }

  if (sortedIndices.length < combined.length) {
    const sortedSet = new Set(sortedIndices);
    const remaining = combined
      .map((_, idx) => idx)
      .filter((idx) => !sortedSet.has(idx));
    const names = combined.map((a) => a.name);
    const cycleChain = extractCycleChain(remaining, edges, names);
    const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
    const hasConfigOrder = remaining.some((idx) => {
      const nm = combined[idx]!.name;
      return aspectRules?.[nm] !== undefined || policyOrderByAspect.has(nm);
    });
    diagnostics.push({
      severity: "error",
      code: "aspect-order-cycle",
      errorCode: cycleMeta?.code ?? "SC4034",
      ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
      file: hasConfigOrder ? "supacloud.config.ts" : fallbackFile,
      message: `Aspect topological ordering cycle detected on ${ownerLabel}: ${cycleChain}.`,
      suggestion: "Break contradictory before/after ordering constraints in defineStaticAspect, aspectRules, aspectPolicies, or fabrics.",
    });
    return [...combined];
  }

  return sortedIndices.map((idx) => combined[idx]!);
}

function validateGlobalAspectRuleCycles(
  aspectRules: AspectRulesMap | undefined,
  diagnostics: Diagnostic[],
): void {
  if (!aspectRules) return;
  const names = Object.keys(aspectRules).sort();
  if (names.length === 0) return;

  const allNamesSet = new Set<string>(names);
  for (const rule of Object.values(aspectRules)) {
    for (const b of rule.before ?? []) allNamesSet.add(b);
    for (const a of rule.after ?? []) allNamesSet.add(a);
  }
  const allNames = [...allNamesSet].sort();
  const idxByName = new Map(allNames.map((n, i) => [n, i]));
  const edges = new Map<number, Set<number>>();
  const inDegree = new Array<number>(allNames.length).fill(0);

  for (const [name, rule] of Object.entries(aspectRules)) {
    const i = idxByName.get(name)!;
    for (const b of rule.before ?? []) {
      const j = idxByName.get(b)!;
      if (i === j) {
        const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
        diagnostics.push({
          severity: "error",
          code: "aspect-order-cycle",
          errorCode: cycleMeta?.code ?? "SC4034",
          ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
          file: "supacloud.config.ts",
          message: `Aspect topological ordering cycle detected in aspectRules: ${name} -> ${name}.`,
          suggestion: `Remove self-referential before/after constraint on "${name}" in aspectRules.`,
        });
        return;
      }
      let set = edges.get(i);
      if (!set) {
        set = new Set();
        edges.set(i, set);
      }
      if (!set.has(j)) {
        set.add(j);
        inDegree[j]! += 1;
      }
    }
    for (const a of rule.after ?? []) {
      const j = idxByName.get(a)!;
      if (i === j) {
        const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
        diagnostics.push({
          severity: "error",
          code: "aspect-order-cycle",
          errorCode: cycleMeta?.code ?? "SC4034",
          ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
          file: "supacloud.config.ts",
          message: `Aspect topological ordering cycle detected in aspectRules: ${name} -> ${name}.`,
          suggestion: `Remove self-referential before/after constraint on "${name}" in aspectRules.`,
        });
        return;
      }
      let set = edges.get(j);
      if (!set) {
        set = new Set();
        edges.set(j, set);
      }
      if (!set.has(i)) {
        set.add(i);
        inDegree[i]! += 1;
      }
    }
  }

  const ready: number[] = [];
  for (let i = 0; i < allNames.length; i += 1) {
    if (inDegree[i] === 0) ready.push(i);
  }
  const visited: number[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => a - b);
    const curr = ready.shift()!;
    visited.push(curr);
    for (const next of edges.get(curr) ?? []) {
      inDegree[next]! -= 1;
      if (inDegree[next] === 0) ready.push(next);
    }
  }

  if (visited.length < allNames.length) {
    const visitedSet = new Set(visited);
    const remaining = allNames.map((_, idx) => idx).filter((idx) => !visitedSet.has(idx));
    const cycleChain = extractCycleChain(remaining, edges, allNames);
    const cycleMeta = COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"];
    diagnostics.push({
      severity: "error",
      code: "aspect-order-cycle",
      errorCode: cycleMeta?.code ?? "SC4034",
      ...(cycleMeta ? { docsUrl: cycleMeta.docsUrl } : {}),
      file: "supacloud.config.ts",
      message: `Aspect topological ordering cycle detected in aspectRules: ${cycleChain}.`,
      suggestion: "Break contradictory before/after ordering constraints in supacloud.config.ts aspectRules.",
    });
  }
}

type JsonPlainObject = { readonly [key: string]: StaticAspectJsonValue };

function isPlainJsonObject(val: StaticAspectJsonValue | undefined): val is JsonPlainObject {
  return val !== undefined && val !== null && typeof val === "object" && !Array.isArray(val);
}

function deepMergeJsonObjects(base: JsonPlainObject, override: JsonPlainObject): JsonPlainObject {
  const out: Record<string, StaticAspectJsonValue> = { ...base };
  for (const [key, overVal] of Object.entries(override)) {
    const baseVal = out[key];
    out[key] = isPlainJsonObject(baseVal) && isPlainJsonObject(overVal)
      ? deepMergeJsonObjects(baseVal, overVal)
      : overVal;
  }
  return out;
}

type AspectSpecificityTier = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

interface TierAspectOccurrence {
  readonly tier: AspectSpecificityTier;
  readonly ref: AspectRefNode;
  readonly policy?: AspectPolicyConfig;
}

function emitExplicitAspectOrderViolationIfReordered(
  directExplicit: readonly AspectRefNode[],
  ordered: readonly AspectRefNode[],
  target: {
    readonly ownerKind: "module" | "route" | "command" | "job";
    readonly ownerClass: string;
    readonly routeHandler?: string;
  },
  ownerLabel: string,
  targetFile: string,
  strictExplicitOrder: boolean,
  diagnostics: Diagnostic[],
): void {
  if (directExplicit.length < 2) return;
  const directNames = directExplicit.map((r) => r.name);
  const directNameSet = new Set(directNames);
  if (directNameSet.size !== directNames.length) return;
  const orderedDirectNames: string[] = [];
  for (const ref of ordered) {
    if (directNameSet.has(ref.name) && !orderedDirectNames.includes(ref.name)) {
      orderedDirectNames.push(ref.name);
    }
  }
  if (orderedDirectNames.length !== directNames.length) return;
  const reordered = orderedDirectNames.some((n, idx) => n !== directNames[idx]);
  if (!reordered) return;
  const orderMeta = COMPILER_DIAGNOSTIC_CODES["explicit-aspect-order-violation"];
  diagnostics.push({
    severity: strictExplicitOrder ? "error" : "warn",
    code: "explicit-aspect-order-violation",
    errorCode: orderMeta?.code ?? "SC4038",
    ...(orderMeta ? { docsUrl: orderMeta.docsUrl } : {}),
    file: targetFile,
    message: `Explicit aspects on ${ownerLabel} [${directNames.join(", ")}] violate topological ordering constraints; effective order is [${orderedDirectNames.join(", ")}].`,
    suggestion: `Reorder the explicit aspects array on ${ownerLabel} to [${orderedDirectNames.join(", ")}] so source declaration order matches compiled execution order.`,
    fix: {
      type: "reorder_explicit_aspects",
      targetFile,
      ownerKind: target.ownerKind,
      ownerClass: target.ownerClass,
      ...(target.routeHandler ? { routeHandler: target.routeHandler } : {}),
      expectedOrder: orderedDirectNames,
    },
  });
}

function checkAspectMutualExclusion(
  pipeline: readonly AspectRefNode[],
  policyByAspect: ReadonlyMap<string, AspectPolicyConfig>,
  aspectRules: AspectRulesMap | undefined,
  ownerLabel: string,
  fallbackFile: string,
  moduleFileByFabricId: ReadonlyMap<string, string>,
  diagnostics: Diagnostic[],
  explicitTarget?: {
    readonly ownerKind: "module" | "route" | "command" | "job";
    readonly ownerClass: string;
    readonly routeHandler?: string;
  },
  alreadyReportedPairs?: Set<string>,
): void {
  if (pipeline.length < 2) return;
  const mutexMeta = COMPILER_DIAGNOSTIC_CODES["aspect-mutual-exclusion-violation"];
  const seenPairs = new Set<string>(alreadyReportedPairs ?? []);

  const effectiveRoleOf = (ref: AspectRefNode): string | undefined =>
    ref.role ?? BUILTIN_ASPECT_INTRINSIC_META[ref.name]?.role;

  const conflictsFor = (ref: AspectRefNode): readonly string[] => {
    const list: string[] = [];
    for (const c of ref.intrinsicConflictsWith ?? []) list.push(c.trim());
    for (const c of aspectRules?.[ref.name]?.conflictsWith ?? []) list.push(c.trim());
    for (const c of policyByAspect.get(ref.name)?.conflictsWith ?? []) list.push(c.trim());
    return list.filter(Boolean);
  };

  const buildFixFor = (candidate: AspectRefNode): DiagnosticFix | undefined => {
    const isDirectExplicit =
      explicitTarget !== undefined
      && (candidate.binding === undefined || candidate.binding === "explicit")
      && candidate.declaredBy !== "inherited"
      && candidate.declaredBy !== "controller"
      && candidate.declaredBy !== "module"
      && !candidate.requiredBy;
    if (isDirectExplicit && explicitTarget) {
      return {
        type: "remove_explicit_aspect",
        targetFile: fallbackFile,
        ownerKind: explicitTarget.ownerKind,
        ownerClass: explicitTarget.ownerClass,
        ...(explicitTarget.routeHandler ? { routeHandler: explicitTarget.routeHandler } : {}),
        aspect: candidate.name,
      };
    }
    const pol = policyByAspect.get(candidate.name);
    if (pol?.fabricId) {
      const targetFile = moduleFileByFabricId.get(pol.fabricId) ?? "supacloud.config.ts";
      const targetModule = pol.fabricId.startsWith("module:")
        ? pol.fabricId.slice("module:".length)
        : pol.fabricId.startsWith("transitive-module:")
          ? pol.fabricId.slice("transitive-module:".length)
          : undefined;
      const targetController = pol.fabricId.startsWith("controller:")
        ? pol.fabricId.slice("controller:".length).split(".").pop()
        : undefined;
      return {
        type: "remove_fabric_weave_rule",
        targetFile,
        policyId: pol.id,
        fabricId: pol.fabricId,
        ...(targetModule ? { targetModule } : {}),
        ...(targetController ? { targetController } : {}),
      };
    }
    if (pol) {
      return {
        type: "remove_aspect_policy",
        targetFile: "supacloud.config.ts",
        policyId: pol.id,
      };
    }
    return undefined;
  };

  for (let i = 0; i < pipeline.length; i += 1) {
    const left = pipeline[i]!;
    const rules = conflictsFor(left);
    if (rules.length === 0) continue;
    for (let j = 0; j < pipeline.length; j += 1) {
      if (i === j) continue;
      const right = pipeline[j]!;
      const rightRole = effectiveRoleOf(right);
      const matchedSelector = rules.find((sel) =>
        sel.startsWith("role:")
          ? rightRole !== undefined && rightRole === sel.slice("role:".length)
          : right.name === sel,
      );
      if (!matchedSelector) continue;
      const pairKey = [left.name, right.name].sort().join("<>");
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      alreadyReportedPairs?.add(pairKey);
      const fix = buildFixFor(right) ?? buildFixFor(left);
      diagnostics.push({
        severity: "error",
        code: "aspect-mutual-exclusion-violation",
        errorCode: mutexMeta?.code ?? "SC4053",
        ...(mutexMeta ? { docsUrl: mutexMeta.docsUrl } : {}),
        file: fallbackFile,
        message: `Mutually exclusive aspects "${left.name}" and "${right.name}" cannot be woven onto ${ownerLabel} simultaneously (conflictsWith: "${matchedSelector}").`,
        suggestion: `Remove or skip one of "${left.name}" / "${right.name}" on ${ownerLabel}, or narrow the conflicting policy/fabric selector.`,
        ...(fix ? { fix } : {}),
      });
    }
  }
}

async function weaveAspects(
  defaults: readonly AspectRefNode[],
  matchedPolicies: readonly ResolvedPolicyEntry[],
  autoContractRefs: readonly AspectRefNode[] | undefined,
  wovenModuleAspects: readonly AspectRefNode[] | undefined,
  reportedModuleConflictPairs: ReadonlySet<string>,
  explicit: readonly AspectRefNode[] | undefined,
  skips: readonly AspectSkipNode[] | undefined,
  configuredNames: ReadonlySet<string>,
  aspectRules: AspectRulesMap | undefined,
  targetCtx: AspectTargetEligibilityContext,
  contractCtx: AspectTargetContractContext,
  projectRoot: string,
  rootDir: string,
  metaCache: AspectMetadataCache,
  diagnostics: Diagnostic[],
  ownerLabel: string,
  fallbackFile: string,
  suppressTargetOrderCycles: boolean,
  moduleFileByFabricId: ReadonlyMap<string, string>,
  strictExplicitOrder: boolean,
  explicitTarget?: { readonly ownerKind: "route" | "command" | "job"; readonly ownerClass: string; readonly routeHandler?: string },
  controllerSkips?: readonly AspectSkipNode[],
): Promise<AspectRefNode[] | undefined> {
  // Collect prerequisite & inherited/controller cascaded names and semantic roles so audited skips never trigger spurious SC4032
  const effectiveConfiguredNames = new Set<string>(configuredNames);
  for (const exp of explicit ?? []) {
    if (exp.declaredBy === "inherited" || exp.declaredBy === "controller") {
      effectiveConfiguredNames.add(exp.name);
      const expRole = effectiveRoleOfAspectRef(exp);
      if (expRole) effectiveConfiguredNames.add(`role:${expRole}`);
    }
  }
  for (const cand of [...defaults, ...matchedPolicies.map((m) => m.ref), ...(autoContractRefs ?? [])]) {
    const cRole = effectiveRoleOfAspectRef(cand);
    if (cRole) effectiveConfiguredNames.add(`role:${cRole}`);
  }
  for (const cand of [...defaults, ...matchedPolicies.map((m) => m.ref), ...(explicit ?? [])]) {
    for (const req of cand.intrinsicRequires ?? []) {
      const reqName = req.name.trim();
      if (reqName) {
        effectiveConfiguredNames.add(reqName);
        const reqRole = BUILTIN_ASPECT_INTRINSIC_META[reqName]?.role;
        if (reqRole) effectiveConfiguredNames.add(`role:${reqRole}`);
      }
    }
    for (const req of aspectRules?.[cand.name]?.requires ?? []) {
      const reqName = req.name.trim();
      if (reqName) {
        effectiveConfiguredNames.add(reqName);
        const reqRole = BUILTIN_ASPECT_INTRINSIC_META[reqName]?.role;
        if (reqRole) effectiveConfiguredNames.add(`role:${reqRole}`);
      }
    }
  }
  for (const entry of matchedPolicies) {
    for (const req of entry.policy.requires ?? []) {
      const reqName = req.name.trim();
      if (reqName) {
        effectiveConfiguredNames.add(reqName);
        const reqRole = BUILTIN_ASPECT_INTRINSIC_META[reqName]?.role;
        if (reqRole) effectiveConfiguredNames.add(`role:${reqRole}`);
      }
    }
  }

  const hasAnyConfiguredName = [...effectiveConfiguredNames].some((k) => !k.startsWith("role:"));
  const ctrlSkipKeySet = new Set(
    (controllerSkips ?? []).map((s) => `${s.name}@@${s.line ?? -1}`),
  );
  const skipSet = new Set<string>();
  const skipRolesBelowController = new Set<string>();
  const skipRolesIncludingController = new Set<string>();
  let skipWildcardBelowController = false;
  let skipWildcardIncludingController = false;

  for (const skip of skips ?? []) {
    const trimmedSkip = skip.name.trim();
    const isFromController = ctrlSkipKeySet.has(`${skip.name}@@${skip.line ?? -1}`);
    let isKnownSkip = false;
    if (trimmedSkip === "*") {
      isKnownSkip = hasAnyConfiguredName;
      skipWildcardBelowController = true;
      if (!isFromController) skipWildcardIncludingController = true;
    } else if (trimmedSkip.startsWith("role:")) {
      const roleName = trimmedSkip.slice("role:".length).trim();
      if (roleName) {
        isKnownSkip = effectiveConfiguredNames.has(`role:${roleName}`);
        skipRolesBelowController.add(roleName);
        if (!isFromController) skipRolesIncludingController.add(roleName);
      }
    } else {
      skipSet.add(skip.name);
      isKnownSkip = effectiveConfiguredNames.has(skip.name);
    }
    if (!isKnownSkip) {
      diagnostics.push({
        severity: "warn",
        code: "unknown-skip-aspect",
        errorCode: "SC4032",
        file: skip.file ?? fallbackFile,
        ...(skip.line === undefined ? {} : { line: skip.line }),
        message: `${ownerLabel} declares skipAspects for "${skip.name}", which is not configured in defaultAspects, aspectPolicies, fabrics, or requires.`,
        suggestion: "Remove obsolete skipAspects entries or verify the aspect name / role:<role> selector in supacloud.config.ts.",
        fix: {
          type: "remove_obsolete_skip_aspect",
          targetFile: skip.file ?? fallbackFile,
          aspect: skip.name,
        },
      });
    }
  }

  const isSkippedBelowController = (ref: AspectRefNode): boolean => {
    if (skipWildcardBelowController || skipSet.has(ref.name)) return true;
    if (skipRolesBelowController.size > 0) {
      const role = effectiveRoleOfAspectRef(ref);
      if (role !== undefined && skipRolesBelowController.has(role)) return true;
    }
    return false;
  };
  const isSkippedControllerTier = (ref: AspectRefNode): boolean => {
    if (skipWildcardIncludingController || skipSet.has(ref.name)) return true;
    if (skipRolesIncludingController.size > 0) {
      const role = effectiveRoleOfAspectRef(ref);
      if (role !== undefined && skipRolesIncludingController.has(role)) return true;
    }
    return false;
  };

  // Pre-filter `ifEligible: true` (`AddAspectIfEligible`) policies before conflict checking and weaving
  const eligibleMatchedPolicies = matchedPolicies.filter(
    (entry) =>
      !isSkippedBelowController(entry.ref)
      && (entry.policy.ifEligible !== true || isPolicyEntryEligibleForTarget(entry, aspectRules, targetCtx, ownerLabel)),
  );

  const tier1Policies = eligibleMatchedPolicies.filter(
    (e) =>
      !e.policy.fabricId?.startsWith("module:")
      && !e.policy.fabricId?.startsWith("transitive-module:")
      && !e.policy.fabricId?.startsWith("controller:"),
  );
  const tier2TransitivePolicies = eligibleMatchedPolicies.filter((e) =>
    Boolean(e.policy.fabricId?.startsWith("transitive-module:")),
  );
  const tier3ModulePolicies = eligibleMatchedPolicies.filter((e) =>
    Boolean(e.policy.fabricId?.startsWith("module:")),
  );
  const tier5ControllerFabricPolicies = eligibleMatchedPolicies.filter((e) =>
    Boolean(e.policy.fabricId?.startsWith("controller:")),
  );

  const conflictMeta = COMPILER_DIAGNOSTIC_CODES["aspect-policy-conflict"];
  const detectSameTierPolicyConflicts = (
    entries: readonly ResolvedPolicyEntry[],
    tierKind: "project" | "transitive-module" | "own-module" | "own-controller",
  ): Set<string> => {
    const conflictedNames = new Set<string>();
    const seen = new Map<string, { policyId: string; argsKey?: string }>();
    for (const entry of entries) {
      const currArgsKey = entry.ref.factoryArgs !== undefined ? canonical(entry.ref.factoryArgs) : undefined;
      const first = seen.get(entry.ref.name);
      if (first !== undefined) {
        conflictedNames.add(entry.ref.name);
        const argDiffDetail =
          first.argsKey !== undefined || currArgsKey !== undefined
            ? ` (args: ${first.argsKey ?? "none"} vs ${currArgsKey ?? "none"})`
            : "";
        const conflictFile =
          tierKind === "own-module" || tierKind === "own-controller" || tierKind === "transitive-module"
            ? (entry.policy.fabricId ? (moduleFileByFabricId.get(entry.policy.fabricId) ?? fallbackFile) : fallbackFile)
            : "supacloud.config.ts";
        const targetModName =
          entry.policy.fabricId?.startsWith("module:")
            ? entry.policy.fabricId.slice("module:".length)
            : entry.policy.fabricId?.startsWith("transitive-module:")
              ? entry.policy.fabricId.slice("transitive-module:".length)
              : undefined;
        const targetCtrlName = entry.policy.fabricId?.startsWith("controller:")
          ? entry.policy.fabricId.slice("controller:".length).split(".")[1]
          : undefined;
        diagnostics.push({
          severity: "error",
          code: "aspect-policy-conflict",
          errorCode: conflictMeta?.code ?? "SC4033",
          ...(conflictMeta ? { docsUrl: conflictMeta.docsUrl } : {}),
          file: conflictFile,
          message: `${ownerLabel} matched conflicting aspectPolicies "${first.policyId}" and "${entry.policy.id}" that both weave aspect "${entry.ref.name}"${argDiffDetail}.`,
          suggestion: `Narrow match selectors on "${first.policyId}" and "${entry.policy.id}" so at most one policy weaves "${entry.ref.name}" onto ${ownerLabel}, or consolidate them into a single policy.`,
          fix: entry.policy.fabricId
            ? {
                type: "remove_fabric_weave_rule",
                targetFile: conflictFile,
                policyId: entry.policy.id,
                fabricId: entry.policy.fabricId,
                ...(targetModName !== undefined ? { targetModule: targetModName } : {}),
                ...(targetCtrlName !== undefined ? { targetController: targetCtrlName } : {}),
              }
            : {
                type: "remove_aspect_policy",
                targetFile: "supacloud.config.ts",
                policyId: entry.policy.id,
              },
        });
      } else {
        seen.set(entry.ref.name, {
          policyId: entry.policy.id,
          ...(currArgsKey !== undefined ? { argsKey: currArgsKey } : {}),
        });
      }
    }
    return conflictedNames;
  };

  const tier1Conflicts = detectSameTierPolicyConflicts(tier1Policies, "project");
  const tier2Conflicts = detectSameTierPolicyConflicts(tier2TransitivePolicies, "transitive-module");
  const tier3Conflicts = detectSameTierPolicyConflicts(tier3ModulePolicies, "own-module");
  const tier5Conflicts = detectSameTierPolicyConflicts(tier5ControllerFabricPolicies, "own-controller");

  // 8-tier specificity cascade:
  // Tier 0: defaultAspects
  // Tier 1: project fabrics / aspectPolicies
  // Tier 2: imported SDK/platform TransitiveModuleFabric (`transitive-module:<mod>`)
  // Tier 3: own colocated @Module({ fabric }) (`module:<mod>`)
  // Tier 4: base-class inherited aspects
  // Tier 5: colocated @Controller({ fabric }) (`controller:<mod>.<ctrl>`)
  // Tier 6: @Controller({ aspects })
  // Tier 7: operation-explicit @Get/@Post/@Command/@Job
  const activeExplicit = (explicit ?? []).filter((ref) => {
    if (ref.declaredBy === "inherited") return !isSkippedBelowController(ref);
    if (ref.declaredBy === "controller") return !isSkippedControllerTier(ref);
    return !skipSet.has(ref.name);
  });
  const explicitNameSet = new Set(activeExplicit.map((r) => r.name));
  const activeAutoContracts = (autoContractRefs ?? []).filter(
    (ref) => !isSkippedBelowController(ref) && !explicitNameSet.has(ref.name),
  );
  const allOccurrences: TierAspectOccurrence[] = [
    ...defaults
      .filter((ref) => !isSkippedBelowController(ref))
      .map((ref): TierAspectOccurrence => ({ tier: 0, ref })),
    ...tier1Policies.map((e): TierAspectOccurrence => ({ tier: 1, ref: e.ref, policy: e.policy })),
    ...activeAutoContracts.map((ref): TierAspectOccurrence => ({ tier: 1, ref })),
    ...tier2TransitivePolicies.map((e): TierAspectOccurrence => ({ tier: 2, ref: e.ref, policy: e.policy })),
    ...tier3ModulePolicies.map((e): TierAspectOccurrence => ({ tier: 3, ref: e.ref, policy: e.policy })),
    ...activeExplicit
      .filter((ref) => ref.declaredBy === "inherited")
      .map((ref): TierAspectOccurrence => ({ tier: 4, ref })),
    ...tier5ControllerFabricPolicies.map((e): TierAspectOccurrence => ({ tier: 5, ref: e.ref, policy: e.policy })),
    ...activeExplicit
      .filter((ref) => ref.declaredBy === "controller")
      .map((ref): TierAspectOccurrence => ({ tier: 6, ref })),
    ...activeExplicit
      .filter((ref) => ref.declaredBy !== "inherited" && ref.declaredBy !== "controller")
      .map((ref): TierAspectOccurrence => ({ tier: 7, ref })),
  ];
  if (allOccurrences.length === 0) return undefined;

  const occurrencesByName = new Map<string, TierAspectOccurrence[]>();
  for (const occ of allOccurrences) {
    const list = occurrencesByName.get(occ.ref.name) ?? [];
    list.push(occ);
    occurrencesByName.set(occ.ref.name, list);
  }

  const selectedWinnerSet = new Set<TierAspectOccurrence>();
  const mergedWinnerRef = new Map<TierAspectOccurrence, AspectRefNode>();

  for (const [name, occs] of occurrencesByName.entries()) {
    const maxTier = occs[occs.length - 1]!.tier;
    const maxTierOccs = occs.filter((o) => o.tier === maxTier);
    const hasSameTierConflict =
      (maxTier === 1 && tier1Conflicts.has(name))
      || (maxTier === 2 && tier2Conflicts.has(name))
      || (maxTier === 3 && tier3Conflicts.has(name))
      || (maxTier === 5 && tier5Conflicts.has(name));
    if (hasSameTierConflict) {
      for (const conflictOcc of maxTierOccs) {
        selectedWinnerSet.add(conflictOcc);
      }
      continue;
    }

    const winner = maxTierOccs[maxTierOccs.length - 1]!;
    selectedWinnerSet.add(winner);

    const strategy = [...occs].reverse().find((o) => o.ref.optionsStrategy !== undefined)?.ref.optionsStrategy ?? "replace";
    if (strategy === "merge" && occs.length > 1) {
      let mergedObj: JsonPlainObject | undefined;
      for (const occ of occs) {
        const firstArg = occ.ref.factoryArgs?.[0];
        if (isPlainJsonObject(firstArg)) {
          mergedObj = mergedObj === undefined ? firstArg : deepMergeJsonObjects(mergedObj, firstArg);
        }
      }
      if (mergedObj !== undefined) {
        const tailArgs = winner.ref.factoryArgs !== undefined ? winner.ref.factoryArgs.slice(1) : [];
        const mergedArgs: StaticAspectJsonValue[] = [mergedObj, ...tailArgs];
        const updatedRef: AspectRefNode = {
          ...winner.ref,
          factoryArgs: mergedArgs,
          expression: `${winner.ref.name}(${mergedArgs.map((arg) => JSON.stringify(arg)).join(", ")})`,
        };
        const hydratedMerged = await hydrateExplicitAspectRef(updatedRef, projectRoot, rootDir, metaCache);
        mergedWinnerRef.set(winner, hydratedMerged);
      }
    }
  }

  const seedCombined: AspectRefNode[] = [];
  const policyByAspect = new Map<string, AspectPolicyConfig>();
  const policyOrderByAspect = new Map<string, AspectOrderConfig>();

  for (const occ of allOccurrences) {
    if (!selectedWinnerSet.has(occ)) continue;
    const finalRef = mergedWinnerRef.get(occ) ?? occ.ref;
    seedCombined.push(finalRef);
    if (occ.policy !== undefined) {
      if (!policyByAspect.has(finalRef.name)) {
        policyByAspect.set(finalRef.name, occ.policy);
      }
      if (occ.policy.before !== undefined || occ.policy.after !== undefined) {
        policyOrderByAspect.set(finalRef.name, {
          ...(occ.policy.before !== undefined ? { before: occ.policy.before } : {}),
          ...(occ.policy.after !== undefined ? { after: occ.policy.after } : {}),
        });
      }
    }
  }

  if (seedCombined.length === 0) return undefined;

  // 1. Expand transitive prerequisite child aspects (`requires` — Metalama IAspect.AddAspect)
  const combined = await expandAspectPrerequisites(
    seedCombined,
    skipSet,
    policyByAspect,
    aspectRules,
    projectRoot,
    rootDir,
    metaCache,
    diagnostics,
    ownerLabel,
    fallbackFile,
    skipRolesBelowController,
  );
  if (combined.length === 0) return undefined;

  // 2. Verify Metalama-style compile-time target eligibility (`SC4035`) and target contracts (`SC4036`)
  for (const ref of combined) {
    const intrinsicElig = ref.intrinsicEligibility;
    const globalElig = aspectRules?.[ref.name]?.eligibility;
    const pol = policyByAspect.get(ref.name);
    const polElig = pol?.eligibility;
    const polDiagFile =
      pol?.fabricId?.startsWith("module:")
        ? fallbackFile
        : pol?.fabricId?.startsWith("transitive-module:")
          ? (moduleFileByFabricId.get(pol.fabricId) ?? fallbackFile)
          : "supacloud.config.ts";
    const isExplicit = (ref.binding === undefined || ref.binding === "explicit") && !ref.requiredBy;
    const diagFile =
      isExplicit || ref.declaredBy === "moduleFabric"
        ? fallbackFile
        : ref.declaredBy === "transitiveModuleFabric" && ref.fabricId
          ? (moduleFileByFabricId.get(ref.fabricId) ?? fallbackFile)
          : "supacloud.config.ts";
    const explicitFix: DiagnosticFix | undefined =
      isExplicit && explicitTarget
        ? {
            type: "remove_explicit_aspect",
            targetFile: fallbackFile,
            ownerKind: explicitTarget.ownerKind,
            ownerClass: explicitTarget.ownerClass,
            ...(explicitTarget.routeHandler ? { routeHandler: explicitTarget.routeHandler } : {}),
            aspect: ref.name,
          }
        : undefined;
    if (intrinsicElig) {
      checkSingleEligibilityRule(ref.name, intrinsicElig, targetCtx, ownerLabel, diagFile, diagnostics, explicitFix);
    }
    if (globalElig) {
      checkSingleEligibilityRule(ref.name, globalElig, targetCtx, ownerLabel, diagFile, diagnostics, explicitFix);
    }
    if (polElig) {
      checkSingleEligibilityRule(ref.name, polElig, targetCtx, ownerLabel, polDiagFile, diagnostics, undefined);
    }

    const intrinsicContract = ref.intrinsicTargetContract;
    const globalContract = aspectRules?.[ref.name]?.requireTargetContract;
    const polContract = pol?.requireTargetContract;
    if (intrinsicContract) {
      checkSingleTargetContractRule(ref.name, intrinsicContract, contractCtx, ownerLabel, diagFile, diagnostics);
    }
    if (globalContract) {
      checkSingleTargetContractRule(ref.name, globalContract, contractCtx, ownerLabel, diagFile, diagnostics);
    }
    if (polContract) {
      checkSingleTargetContractRule(ref.name, polContract, contractCtx, ownerLabel, polDiagFile, diagnostics);
    }
  }

  // 3. Verify mutual-exclusion constraints (`conflictsWith` -> `SC4053`) across module + boundary pipeline
  checkAspectMutualExclusion(
    [...(wovenModuleAspects ?? []), ...combined],
    policyByAspect,
    aspectRules,
    ownerLabel,
    fallbackFile,
    moduleFileByFabricId,
    diagnostics,
    explicitTarget,
    new Set(reportedModuleConflictPairs),
  );

  // 4. Apply deterministic Kahn topological sort over intrinsic + configured `before` / `after` constraints (`SC4034` on cycle)
  const localOrderDiags: Diagnostic[] = [];
  const ordered = sortAspectsTopologically(
    combined,
    policyOrderByAspect,
    aspectRules,
    ownerLabel,
    fallbackFile,
    localOrderDiags,
    policyByAspect,
  );
  if (!suppressTargetOrderCycles) {
    diagnostics.push(...localOrderDiags);
  }
  if (explicitTarget && !hasGlobalCycleOrLocalCycle(suppressTargetOrderCycles, localOrderDiags)) {
    const directExplicit = activeExplicit.filter(
      (ref) => ref.declaredBy !== "inherited" && ref.declaredBy !== "controller" && !ref.requiredBy,
    );
    emitExplicitAspectOrderViolationIfReordered(
      directExplicit,
      ordered,
      explicitTarget,
      ownerLabel,
      fallbackFile,
      strictExplicitOrder,
      diagnostics,
    );
  }
  return ordered;
}

function hasGlobalCycleOrLocalCycle(
  suppressTargetOrderCycles: boolean,
  localOrderDiags: readonly Diagnostic[],
): boolean {
  return suppressTargetOrderCycles || localOrderDiags.some((d) => d.code === "aspect-order-cycle");
}

/**
 * Statically weaves configured `defaultAspects`, declarative `aspectPolicies` / `fabrics`,
 * colocated & transitive `@Module({ fabric })` weave rules, transitive `requires` prerequisite aspects,
 * intrinsic + configured topological `before` / `after` ordering (`SC4034` / `SC4038`), compile-time target
 * `eligibility` guards (`SC4035`), and target contract assertions (`SC4036`) into module, route,
 * command, and job boundaries while honoring audited `skipAspects: [{ name, reason }]` and
 * detecting policy conflicts (`SC4033`).
 * Zero runtime reflection or pointcut scanning; results emit directly into
 * `generated/application.ts` and `executionPlan`.
 */
export async function resolveDefaultAspects(
  graph: ApplicationGraph,
  defaultAspects: DefaultAspectsConfig | undefined,
  rootDir: string,
  aspectPolicies?: readonly AspectPolicyConfig[],
  aspectRules?: AspectRulesMap,
  options?: {
    readonly strictExplicitAspectOrder?: boolean;
    readonly contracts?: readonly ContractValidatorSpec[];
  },
): Promise<{ graph: ApplicationGraph; diagnostics: Diagnostic[] }> {
  const diagnostics: Diagnostic[] = [];
  const strictExplicitOrder = options?.strictExplicitAspectOrder === true;
  const effectiveContracts = collectEffectiveContractSpecs(graph, options?.contracts);
  const autoWovenContracts = resolveAutoWovenContractRefsForGraph(graph, effectiveContracts);
  const routeSpecs = defaultAspects?.route ?? [];
  const commandSpecs = defaultAspects?.command ?? [];
  const jobSpecs = defaultAspects?.job ?? [];
  const loweredModuleFabrics = lowerModuleFabricsFromGraph(graph);
  const loweredControllerFabrics = lowerControllerFabricsFromGraph(graph);
  const existingPolicyIds = new Set((aspectPolicies ?? []).map((p) => p.id));
  const policies: readonly AspectPolicyConfig[] = [
    ...(aspectPolicies ?? []),
    ...loweredModuleFabrics.aspectPolicies.filter((p) => !existingPolicyIds.has(p.id)),
    ...loweredControllerFabrics.aspectPolicies.filter((p) => !existingPolicyIds.has(p.id)),
  ];
  const moduleFileByFabricId = new Map<string, string>(
    graph.modules.flatMap((m): Array<[string, string]> => [
      [`module:${m.name}`, m.file],
      [`transitive-module:${m.name}`, m.file],
      ...m.controllers.map((c): [string, string] => [`controller:${m.name}.${c.className}`, c.file]),
    ]),
  );
  const hasAspectRules = aspectRules !== undefined && Object.keys(aspectRules).length > 0;

  if (hasAspectRules) {
    validateGlobalAspectRuleCycles(aspectRules, diagnostics);
  }
  const hasGlobalRuleCycle = diagnostics.some((d) => d.code === "aspect-order-cycle");

  const hasAnySkip = graph.modules.some((mod) =>
    mod.controllers.some((c) => (c.skipAspects?.length ?? 0) > 0 || c.routes.some((r) => (r.skipAspects?.length ?? 0) > 0))
    || mod.commands.some((cmd) => (cmd.skipAspects?.length ?? 0) > 0)
    || (mod.jobs ?? []).some((job) => (job.skipAspects?.length ?? 0) > 0),
  );
  const hasAnyExplicitAspect = graph.modules.some((mod) =>
    (mod.aspects?.length ?? 0) > 0
    || mod.controllers.some((c) => (c.aspects?.length ?? 0) > 0 || c.routes.some((r) => (r.aspects?.length ?? 0) > 0))
    || mod.commands.some((cmd) => (cmd.aspects?.length ?? 0) > 0)
    || (mod.jobs ?? []).some((job) => (job.aspects?.length ?? 0) > 0),
  );

  if (
    routeSpecs.length === 0
    && commandSpecs.length === 0
    && jobSpecs.length === 0
    && policies.length === 0
    && autoWovenContracts.allNames.size === 0
    && !hasAnySkip
    && !hasAnyExplicitAspect
  ) {
    return { graph, diagnostics };
  }

  const projectRoot = dirname(rootDir);
  const metaCache: AspectMetadataCache = new Map();

  const resolvedRouteDefaults: AspectRefNode[] = [];
  for (const spec of routeSpecs) {
    const ref = await resolveSpecToAspectRef(spec, { kind: "default", boundary: "route" }, rootDir, metaCache, diagnostics);
    if (ref) resolvedRouteDefaults.push(ref);
  }
  const resolvedCommandDefaults: AspectRefNode[] = [];
  for (const spec of commandSpecs) {
    const ref = await resolveSpecToAspectRef(spec, { kind: "default", boundary: "command" }, rootDir, metaCache, diagnostics);
    if (ref) resolvedCommandDefaults.push(ref);
  }
  const resolvedJobDefaults: AspectRefNode[] = [];
  for (const spec of jobSpecs) {
    const ref = await resolveSpecToAspectRef(spec, { kind: "default", boundary: "job" }, rootDir, metaCache, diagnostics);
    if (ref) resolvedJobDefaults.push(ref);
  }

  const resolvedPolicies: ResolvedPolicyEntry[] = [];
  for (const policy of policies) {
    const sourceFile = policy.fabricId ? moduleFileByFabricId.get(policy.fabricId) : undefined;
    const ref = await resolveSpecToAspectRef(
      policy.aspect,
      {
        kind: "policy",
        policyId: policy.id.trim(),
        ...(policy.fabricId !== undefined ? { fabricId: policy.fabricId } : {}),
        ...(sourceFile !== undefined ? { sourceFile } : {}),
        target: policy.target,
      },
      rootDir,
      metaCache,
      diagnostics,
    );
    if (ref) {
      resolvedPolicies.push({ policy, ref });
    }
  }

  const configuredNamesForTarget = (
    target: AspectPolicyTarget,
    defaultSpecs: readonly StaticAspectRefSpec[],
    resolvedDefaults: readonly AspectRefNode[],
  ): Set<string> => {
    const names = new Set(defaultSpecs.map((s) => s.name.trim()).filter(Boolean));
    for (const d of resolvedDefaults) {
      const dRole = effectiveRoleOfAspectRef(d);
      if (dRole) names.add(`role:${dRole}`);
      for (const req of d.intrinsicRequires ?? []) {
        const reqName = req.name.trim();
        if (reqName) {
          names.add(reqName);
          const rRole = BUILTIN_ASPECT_INTRINSIC_META[reqName]?.role;
          if (rRole) names.add(`role:${rRole}`);
        }
      }
    }
    for (const policy of policies) {
      if (policy.target === target) {
        const trimmed = policy.aspect.name.trim();
        if (trimmed) {
          names.add(trimmed);
          const bRole = BUILTIN_ASPECT_INTRINSIC_META[trimmed]?.role;
          if (bRole) names.add(`role:${bRole}`);
        }
        for (const req of policy.requires ?? []) {
          const reqName = req.name.trim();
          if (reqName) {
            names.add(reqName);
            const rRole = BUILTIN_ASPECT_INTRINSIC_META[reqName]?.role;
            if (rRole) names.add(`role:${rRole}`);
          }
        }
      }
    }
    for (const entry of resolvedPolicies) {
      if (entry.policy.target === target) {
        const pRole = effectiveRoleOfAspectRef(entry.ref);
        if (pRole) names.add(`role:${pRole}`);
        for (const req of entry.ref.intrinsicRequires ?? []) {
          const reqName = req.name.trim();
          if (reqName) {
            names.add(reqName);
            const rRole = BUILTIN_ASPECT_INTRINSIC_META[reqName]?.role;
            if (rRole) names.add(`role:${rRole}`);
          }
        }
      }
    }
    return names;
  };

  const routeConfiguredNames = configuredNamesForTarget("route", routeSpecs, resolvedRouteDefaults);
  const commandConfiguredNames = configuredNamesForTarget("command", commandSpecs, resolvedCommandDefaults);
  const jobConfiguredNames = configuredNamesForTarget("job", jobSpecs, resolvedJobDefaults);
  for (const refs of autoWovenContracts.byRoute.values()) {
    for (const r of refs) {
      routeConfiguredNames.add(r.name);
      routeConfiguredNames.add("role:contract");
    }
  }
  for (const refs of autoWovenContracts.byCommand.values()) {
    for (const r of refs) {
      commandConfiguredNames.add(r.name);
      commandConfiguredNames.add("role:contract");
    }
  }
  for (const refs of autoWovenContracts.byJob.values()) {
    for (const r of refs) {
      jobConfiguredNames.add(r.name);
      jobConfiguredNames.add("role:contract");
    }
  }

  const modules = await Promise.all(graph.modules.map(async (mod) => {
    const moduleTags = mod.tags ?? [];

    // Hydrate cross-file explicit module-wide aspects, expand their prerequisites, and topologically sort them
    let wovenModuleAspects: AspectRefNode[] | undefined;
    const reportedModuleConflictPairs = new Set<string>();
    if (mod.aspects && mod.aspects.length > 0) {
      const hydratedModAspects = await Promise.all(
        mod.aspects.map((ref) => hydrateExplicitAspectRef(ref, projectRoot, rootDir, metaCache)),
      );
      const expandedModAspects = await expandAspectPrerequisites(
        hydratedModAspects,
        new Set(),
        new Map(),
        aspectRules,
        projectRoot,
        rootDir,
        metaCache,
        diagnostics,
        `module ${mod.name}`,
        mod.file,
      );
      checkAspectMutualExclusion(
        expandedModAspects,
        new Map(),
        aspectRules,
        `module ${mod.name}`,
        mod.file,
        moduleFileByFabricId,
        diagnostics,
        { ownerKind: "module", ownerClass: mod.className },
        reportedModuleConflictPairs,
      );
      const modOrderDiags: Diagnostic[] = [];
      wovenModuleAspects = sortAspectsTopologically(
        expandedModAspects,
        new Map(),
        aspectRules,
        `module ${mod.name}`,
        mod.file,
        modOrderDiags,
      );
      if (!hasGlobalRuleCycle) {
        diagnostics.push(...modOrderDiags);
        if (!modOrderDiags.some((d) => d.code === "aspect-order-cycle")) {
          emitExplicitAspectOrderViolationIfReordered(
            hydratedModAspects.filter((ref) => !ref.requiredBy),
            wovenModuleAspects,
            { ownerKind: "module", ownerClass: mod.className },
            `module ${mod.name}`,
            mod.file,
            strictExplicitOrder,
            diagnostics,
          );
        }
      }
    }

    const checkModuleAspectsOnTarget = (
      targetCtx: AspectTargetEligibilityContext,
      contractCtx: AspectTargetContractContext,
      ownerLabel: string,
      file: string,
    ): void => {
      for (const ref of wovenModuleAspects ?? []) {
        const elig = ref.intrinsicEligibility ?? aspectRules?.[ref.name]?.eligibility;
        if (elig) {
          checkSingleEligibilityRule(ref.name, elig, targetCtx, ownerLabel, file, diagnostics);
        }
        const contract = ref.intrinsicTargetContract ?? aspectRules?.[ref.name]?.requireTargetContract;
        if (contract) {
          checkSingleTargetContractRule(ref.name, contract, contractCtx, ownerLabel, file, diagnostics);
        }
      }
    };

    const controllers = await Promise.all(mod.controllers.map(async (ctrl) => ({
      ...ctrl,
      routes: await Promise.all(ctrl.routes.map(async (route) => {
        const fullRoutePath = joinRoutePaths(ctrl.path, route.path);
        const operationName = `${route.method} ${fullRoutePath}`;
        const featureTransition = featureTransitionForRoute(mod, ctrl, route);
        const effectiveCommandRef = route.command ?? featureTransition?.command;
        const boundCommand = effectiveCommandRef === undefined
          ? undefined
          : mod.commands.find((c) => c.className === effectiveCommandRef || c.name === effectiveCommandRef);
        const effectivePermission = route.permission ?? boundCommand?.permission ?? featureTransition?.permission;
        const effectiveAuth: RouteAuth = route.auth ?? (effectivePermission === undefined ? "public" : "permission");
        const isStreamingRoute =
          route.sse !== undefined
          || route.ndjson !== undefined
          || route.contract?.response === "stream";
        const isTransactionalRoute =
          (route.command !== undefined && boundCommand?.transaction === "required")
          || featureTransition?.transaction === "required";
        const routeIdempotencyRequired =
          route.idempotency === "required"
          || featureTransition?.idempotency === "required"
          || boundCommand?.idempotency === "required";
        const targetCtx: AspectTargetEligibilityContext = {
          kind: "route",
          moduleName: mod.name,
          moduleTags,
          method: route.method,
          ...(route.auth !== undefined ? { auth: route.auth } : {}),
          effectiveAuth,
          streaming: isStreamingRoute,
          idempotencyRequired: routeIdempotencyRequired,
          insideTransaction:
            route.command !== undefined && boundCommand?.transaction === "required",
        };
        const isReadRoute = route.method === "GET" || route.method === "HEAD" || route.method === "OPTIONS";
        const contractCtx: AspectTargetContractContext = {
          kind: "route",
          moduleName: mod.name,
          moduleTags,
          hasErrorMappings: (route.effect?.errors?.length ?? 0) > 0,
          hasInputSchema:
            (route.body !== undefined && route.schemaKinds?.body !== "opaque")
            || (route.params !== undefined && route.schemaKinds?.params !== "opaque")
            || (route.query !== undefined && route.schemaKinds?.query !== "opaque")
            || Boolean(boundCommand?.input),
          hasResponseSchema:
            (route.response !== undefined && route.schemaKinds?.response !== "opaque")
            || (route.responses !== undefined && Object.keys(route.responses).length > 0)
            || (route.sse !== undefined && route.schemaKinds?.sse !== "opaque")
            || (route.ndjson !== undefined && route.schemaKinds?.ndjson !== "opaque"),
          hasAudit: Boolean(
            boundCommand?.audit?.trim()
            || featureTransition?.audit?.trim()
            || (boundCommand?.branches && boundCommand.branches.length > 0 && boundCommand.branches.every((b) => Boolean(b.audit?.trim()))),
          ),
          idempotencyRequired: routeIdempotencyRequired,
          insideTransaction: isTransactionalRoute,
          isPublicAuth: effectiveAuth === "public",
          hasCacheTags: isReadRoute
            ? (route.tags?.length ?? 0) > 0
            : (route.invalidateTags?.length ?? 0) > 0
              || (featureTransition?.invalidateTags?.length ?? 0) > 0
              || (route.tags?.length ?? 0) > 0,
        };

        checkModuleAspectsOnTarget(targetCtx, contractCtx, `route ${operationName}`, ctrl.file);

        const hydratedExplicit = route.aspects
          ? await Promise.all(route.aspects.map((ref) => hydrateExplicitAspectRef(ref, projectRoot, rootDir, metaCache)))
          : undefined;
        const autoRouteContracts = autoWovenContracts.byRoute.get(`${mod.name}::${ctrl.className}::${route.handler}`);
        const matchedPolicies = resolvedPolicies.filter((entry) => {
          if (
            entry.policy.fabricId?.startsWith("controller:")
            && entry.policy.fabricId !== `controller:${mod.name}.${ctrl.className}`
          ) {
            return false;
          }
          return matchesAspectPolicy(entry.policy, {
            target: "route",
            moduleName: mod.name,
            moduleTags,
            operationName,
            ...(ctrl.implements ? { classImplements: ctrl.implements } : {}),
            ...(ctrl.extendsClasses ? { classExtends: ctrl.extendsClasses } : {}),
            httpMethod: route.method,
            routePath: fullRoutePath,
            effectiveAuth,
            transactional: isTransactionalRoute,
            streaming: isStreamingRoute,
          });
        });
        const woven = await weaveAspects(
          resolvedRouteDefaults,
          matchedPolicies,
          autoRouteContracts,
          wovenModuleAspects,
          reportedModuleConflictPairs,
          hydratedExplicit,
          route.skipAspects,
          routeConfiguredNames,
          aspectRules,
          targetCtx,
          contractCtx,
          projectRoot,
          rootDir,
          metaCache,
          diagnostics,
          `route ${operationName}`,
          ctrl.file,
          hasGlobalRuleCycle,
          moduleFileByFabricId,
          strictExplicitOrder,
          { ownerKind: "route", ownerClass: ctrl.className, routeHandler: route.handler },
          ctrl.skipAspects,
        );
        const nextRoute: RouteNode = { ...route };
        if (woven === undefined) {
          delete nextRoute.aspects;
        } else {
          nextRoute.aspects = woven;
        }
        return nextRoute;
      })),
    })));

    const commands = await Promise.all(mod.commands.map(async (cmd) => {
      const isTransactionalCmd =
        cmd.transaction === "required"
        || (cmd.branches?.some((b) => b.transaction === "required") ?? false);
      const hasBoundRouteBodySchema = mod.controllers.some((c) =>
        c.routes.some(
          (r) =>
            (r.command === cmd.name || r.command === cmd.className)
            && r.body !== undefined
            && r.schemaKinds?.body !== "opaque",
        ),
      );
      const targetCtx: AspectTargetEligibilityContext = {
        kind: "command",
        moduleName: mod.name,
        moduleTags,
        idempotencyRequired: cmd.idempotency === "required",
        insideTransaction: isTransactionalCmd,
      };
      const contractCtx: AspectTargetContractContext = {
        kind: "command",
        moduleName: mod.name,
        moduleTags,
        hasErrorMappings: false,
        hasInputSchema: Boolean(cmd.input) || hasBoundRouteBodySchema,
        hasResponseSchema: Boolean(cmd.output),
        hasAudit: Boolean(
          cmd.audit?.trim()
          || (cmd.branches && cmd.branches.length > 0 && cmd.branches.every((b) => Boolean(b.audit?.trim()))),
        ),
        idempotencyRequired: cmd.idempotency === "required",
        insideTransaction: isTransactionalCmd,
        isPublicAuth: false,
        hasCacheTags: Boolean(
          mod.featureSpec?.transitions.some(
            (t) => (t.command === cmd.name || t.command === cmd.className) && (t.invalidateTags?.length ?? 0) > 0,
          ),
        ),
      };

      checkModuleAspectsOnTarget(targetCtx, contractCtx, `command ${cmd.name}`, cmd.file ?? mod.file);

      const hydratedExplicit = cmd.aspects
        ? await Promise.all(cmd.aspects.map((ref) => hydrateExplicitAspectRef(ref, projectRoot, rootDir, metaCache)))
        : undefined;
      const autoCmdContracts = autoWovenContracts.byCommand.get(`${mod.name}::${cmd.className}::${cmd.name}`);
      const matchedPolicies = resolvedPolicies.filter((entry) =>
        matchesAspectPolicy(entry.policy, {
          target: "command",
          moduleName: mod.name,
          moduleTags,
          operationName: cmd.name,
          ...(cmd.implements ? { classImplements: cmd.implements } : {}),
          ...(cmd.extendsClasses ? { classExtends: cmd.extendsClasses } : {}),
          transactional: isTransactionalCmd,
          streaming: false,
        }),
      );
      const woven = await weaveAspects(
        resolvedCommandDefaults,
        matchedPolicies,
        autoCmdContracts,
        wovenModuleAspects,
        reportedModuleConflictPairs,
        hydratedExplicit,
        cmd.skipAspects,
        commandConfiguredNames,
        aspectRules,
        targetCtx,
        contractCtx,
        projectRoot,
        rootDir,
        metaCache,
        diagnostics,
        `command ${cmd.name}`,
        cmd.file ?? mod.file,
        hasGlobalRuleCycle,
        moduleFileByFabricId,
        strictExplicitOrder,
        { ownerKind: "command", ownerClass: cmd.className },
      );
      const nextCmd = { ...cmd };
      if (woven === undefined) {
        delete nextCmd.aspects;
      } else {
        nextCmd.aspects = woven;
      }
      return nextCmd;
    }));

    const jobs = mod.jobs === undefined
      ? undefined
      : await Promise.all(mod.jobs.map(async (job) => {
          const targetCtx: AspectTargetEligibilityContext = {
            kind: "job",
            moduleName: mod.name,
            moduleTags,
            idempotencyRequired: job.idempotency === "required",
            insideTransaction: false,
          };
          const contractCtx: AspectTargetContractContext = {
            kind: "job",
            moduleName: mod.name,
            moduleTags,
            hasErrorMappings: false,
            hasInputSchema: Boolean(job.input !== undefined && job.schemaKinds?.input !== "opaque"),
            hasResponseSchema: Boolean(job.output !== undefined && job.schemaKinds?.output !== "opaque"),
            hasAudit: false,
            idempotencyRequired: job.idempotency === "required",
            insideTransaction: false,
            isPublicAuth: false,
            hasCacheTags: false,
          };

          checkModuleAspectsOnTarget(targetCtx, contractCtx, `job ${job.name}`, job.file ?? mod.file);

          const hydratedExplicit = job.aspects
            ? await Promise.all(job.aspects.map((ref) => hydrateExplicitAspectRef(ref, projectRoot, rootDir, metaCache)))
            : undefined;
          const autoJobContracts = autoWovenContracts.byJob.get(`${mod.name}::${job.className}::${job.name}`);
          const matchedPolicies = resolvedPolicies.filter((entry) =>
            matchesAspectPolicy(entry.policy, {
              target: "job",
              moduleName: mod.name,
              moduleTags,
              operationName: job.name,
              ...(job.implements ? { classImplements: job.implements } : {}),
              ...(job.extendsClasses ? { classExtends: job.extendsClasses } : {}),
              transactional: false,
              streaming: false,
            }),
          );
          const woven = await weaveAspects(
            resolvedJobDefaults,
            matchedPolicies,
            autoJobContracts,
            wovenModuleAspects,
            reportedModuleConflictPairs,
            hydratedExplicit,
            job.skipAspects,
            jobConfiguredNames,
            aspectRules,
            targetCtx,
            contractCtx,
            projectRoot,
            rootDir,
            metaCache,
            diagnostics,
            `job ${job.name}`,
            job.file ?? mod.file,
            hasGlobalRuleCycle,
            moduleFileByFabricId,
            strictExplicitOrder,
            { ownerKind: "job", ownerClass: job.className },
          );
          const nextJob = { ...job };
          if (woven === undefined) {
            delete nextJob.aspects;
          } else {
            nextJob.aspects = woven;
          }
          return nextJob;
        }));

    return {
      ...mod,
      ...(wovenModuleAspects !== undefined ? { aspects: wovenModuleAspects } : {}),
      controllers,
      commands,
      ...(jobs !== undefined ? { jobs } : {}),
    };
  }));

  // Merge any external DI tokens referenced by newly woven aspects into graph.externalTokens
  const providedTokens = new Set(modules.flatMap((m) => m.providers.flatMap((p) => expandCanonicalTokenAliases(p.token))));
  const externalSet = new Set(graph.externalTokens);
  for (const mod of modules) {
    for (const aspect of collectModuleWovenAspects(mod)) {
      for (const dep of aspect.deps ?? []) {
        if (!providedTokens.has(dep)) {
          externalSet.add(dep);
        }
      }
    }
  }
  const externalTokens = externalSet.size === graph.externalTokens.length
    ? graph.externalTokens
    : [...externalSet].sort();

  return {
    graph: {
      ...graph,
      modules,
      externalTokens,
    },
    diagnostics,
  };
}
