import * as ts from "@supacloud/db/typescript";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, relative, resolve as resolvePath, sep } from "node:path";
import { extractStaticAspectJsonLiteral } from "./aspect-metadata-ast";
import { acquireIncrementalProgramSession, retainTypeServers } from "./program";
import type {
  ApplicationGraph,
  AspectEligibilityConfig,
  AspectPolicyTarget,
  AspectSemanticRole,
  AspectTargetContractConfig,
  CachedFileImportsEntry,
  CachedModuleEntry,
  CommandNode,
  ControllerNode,
  DependencyGraphCache,
  Diagnostic,
  EffectCompilerOptions,
  FabricWeaveConfig,
  FeatureDatabaseSourceNode,
  FeaturePersistenceNode,
  FeatureSpecNode,
  FeatureTransitionNode,
  JobNode,
  JobScheduleNode,
  ModuleFabricImporterNode,
  ModuleFabricNode,
  ModuleFabricScope,
  ModuleFabricVerifyNode,
  ModuleFabricWeaveNode,
  ModuleNode,
  NamingConventionsConfig,
  ProviderNode,
  QueryNode,
  ResourceUseNode,
  RouteAuth,
  RouteNode,
  Scope,
  StaticAspectJsonValue,
  StaticAspectRefSpec,
} from "./types";
import { camelName } from "./util";
import { isDeliveryArtifactPath } from "./delivery-files";
import { scanCommandBoundaries } from "./command-boundary";
import { scanRuntimeDi } from "./static-di";
import {
  type AnalysisContext,
  type AstNode,
  type CallExpression,
  type ClassDeclaration,
  DEFAULT_EFFECT_ANALYSIS_OPTIONS,
  DEFAULT_INCLUDE,
  type Expression,
  type ObjectLiteralExpression,
  type SourceFile,
  type TokenInfo,
  type VariableDeclaration,
  arrayProp,
  booleanProp,
  checkedBranches,
  checkedBranchesFallback,
  checkedCommandMode,
  checkedRpc,
  classDeps,
  collectInheritedClassAspects,
  collectModuleRouteSchemaSkips,
  collectModuleRouteSchemas,
  commandModeProp,
  decoratorArguments,
  decoratorObjectArg,
  descendantsOfKind,
  extractClassHeritageContract,
  extractJsDocExperimentalTag,
  findDecorator,
  getProp,
  hasDestroyHook,
  hasInitHook,
  indexInfraResource,
  infraResourceProp,
  isProjectSourcePath,
  isScope,
  lineOf,
  modulePath,
  nodeText,
  parseAspectRefs,
  parseCodeMetricsThresholdsAst,
  parseCommandSchemaOptions,
  parseInfraResourceUseRefs,
  parseInjectableOptions,
  parseInlineContracts,
  parseJobInteger,
  parseJobOptions,
  parseModuleInfraResources,
  parseRequirePermissionDecorator,
  parseSingleAspectElement,
  parseSkipAspects,
  parseSuppressDiagnostics,
  propertyName,
  rejectUndeclaredResourceUses,
  resolveDeclaration,
  sourcePath,
  stringLiteralProp,
  toCompilerDiagnostic,
  tokenNameOf,
  unwrapForwardRef,
  variableName,
  warn,
  withDiagnosticMetadata,
} from "./analyze-helpers";
import { expandProviderExpressions, parseController, parseFunctionalProvider, parseProvider, scanEffectRuntimeEscapes } from "./analyze-controller";
import { collectModuleRouteReturnProvenance } from "./analyze-provenance";
import { extractInternalVisibilityFromClass } from "./internal-visibility";

/**
 * Analyzes source code under rootDir via the native TypeScript Program API.
 * Decorators are matched by name only (Module/Injectable/Inject/Command/Query/Controller/Get/...),
 * without checking import origins, so this package does not need to depend on @supacloud/app.
 */
export async function analyzeProject(
  rootDir: string,
  include?: readonly string[],
  cache?: DependencyGraphCache,
  changedPaths?: string[],
  effectOptions: EffectCompilerOptions = {},
  outDir?: string,
  virtualFiles?: ReadonlyMap<string, string>,
): Promise<ApplicationGraph> {
  return retainTypeServers(() =>
    analyzeProjectNow(rootDir, include, cache, changedPaths, effectOptions, outDir, virtualFiles),
  );
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function cloneDiagnostics(items: readonly Diagnostic[]): Diagnostic[] {
  return items.map((item) => ({ ...item }));
}

function hasTopLevelExportModifier(statement: ts.Statement): boolean {
  if (!ts.canHaveModifiers(statement)) return false;
  return statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function isAmbientOrGlobalSourceFile(sf: SourceFile): boolean {
  if (sf.isDeclarationFile) return true;
  const isModule = sf.statements.some((statement) =>
    ts.isImportDeclaration(statement)
    || ts.isExportDeclaration(statement)
    || ts.isExportAssignment(statement)
    || ts.isImportEqualsDeclaration(statement)
    || hasTopLevelExportModifier(statement),
  );
  if (!isModule) return true;
  const text = sf.getFullText();
  if (!text.includes("declare")) return false;
  return descendantsOfKind(sf, ts.isModuleDeclaration).some((decl) =>
    (ts.isIdentifier(decl.name) && decl.name.text === "global")
    || ts.isStringLiteral(decl.name),
  );
}

function extractModuleSpecifiers(sf: SourceFile): string[] {
  const specifiers: string[] = [];
  for (const statement of sf.statements) {
    let moduleName: string | undefined;
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      moduleName = statement.moduleSpecifier.text;
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      moduleName = statement.moduleSpecifier.text;
    } else if (
      ts.isImportEqualsDeclaration(statement)
      && ts.isExternalModuleReference(statement.moduleReference)
      && ts.isStringLiteral(statement.moduleReference.expression)
    ) {
      moduleName = statement.moduleReference.expression.text;
    }
    if (moduleName && !moduleName.startsWith("node:")) {
      specifiers.push(moduleName);
    }
  }
  return specifiers;
}

async function buildProjectFileImportGraph(
  sourceFiles: readonly SourceFile[],
  currentFileHashes: ReadonlyMap<string, string>,
  ctx: AnalysisContext,
  fileImportsCache: Map<string, CachedFileImportsEntry> | undefined,
): Promise<Map<string, CachedFileImportsEntry>> {
  const graph = new Map<string, CachedFileImportsEntry>();
  for (const sf of sourceFiles) {
    const rel = sourcePath(ctx.rootDir, sf.fileName);
    const hash = currentFileHashes.get(rel) ?? sha256Hex(sf.getFullText());
    const cached = fileImportsCache?.get(rel);
    if (cached && cached.hash === hash) {
      graph.set(rel, cached);
      continue;
    }
    const resolvedImports = new Set<string>();
    for (const moduleName of extractModuleSpecifiers(sf)) {
      const resolved = (await ctx.program.resolveModuleName(moduleName, sf.fileName)).resolvedModule?.resolvedFileName;
      if (!resolved || !isProjectSourcePath(resolved, ctx.rootDir)) continue;
      const targetSf = ctx.program.getSourceFile(resolved);
      if (targetSf && !targetSf.isDeclarationFile && isProjectSourceFile(targetSf, ctx.rootDir)) {
        resolvedImports.add(sourcePath(ctx.rootDir, targetSf.fileName));
      }
    }
    const entry: CachedFileImportsEntry = {
      hash,
      imports: [...resolvedImports].sort(),
      isAmbientOrGlobal: isAmbientOrGlobalSourceFile(sf),
    };
    fileImportsCache?.set(rel, entry);
    graph.set(rel, entry);
  }
  if (fileImportsCache) {
    for (const key of [...fileImportsCache.keys()]) {
      if (!graph.has(key)) fileImportsCache.delete(key);
    }
  }
  return graph;
}

function computeFileClosureHashes(
  importGraph: ReadonlyMap<string, CachedFileImportsEntry>,
): Map<string, string> {
  const ambientPairs: Array<readonly [string, string]> = [];
  for (const [file, entry] of importGraph.entries()) {
    if (entry.isAmbientOrGlobal) ambientPairs.push([file, entry.hash]);
  }
  ambientPairs.sort(([a], [b]) => a.localeCompare(b));
  const globalAmbientHash = sha256Hex(JSON.stringify(ambientPairs));

  const closureHashes = new Map<string, string>();
  for (const startFile of importGraph.keys()) {
    const visited = new Set<string>([startFile]);
    const queue: string[] = [startFile];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (!current) continue;
      const node = importGraph.get(current);
      if (!node) continue;
      for (const dep of node.imports) {
        if (!visited.has(dep) && importGraph.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    const pairs = [...visited]
      .sort()
      .map((file) => [file, importGraph.get(file)?.hash ?? ""] as const);
    closureHashes.set(startFile, sha256Hex(JSON.stringify({ globalAmbientHash, pairs })));
  }
  return closureHashes;
}

async function analyzeProjectNow(
  rootDir: string,
  include?: readonly string[],
  cache?: DependencyGraphCache,
  changedPaths?: string[],
  effectOptions: EffectCompilerOptions = {},
  outDir?: string,
  virtualFiles?: ReadonlyMap<string, string>,
): Promise<ApplicationGraph> {
  const resolvedRootDir = resolvePath(rootDir);
  const resolvedOutDir = outDir ? resolvePath(outDir) : undefined;
  const isExcludedOutPath = (filePath: string): boolean => {
    if (!resolvedOutDir) return false;
    const abs = resolvePath(filePath);
    return abs === resolvedOutDir || abs.startsWith(`${resolvedOutDir}${sep}`);
  };
  const outRel = resolvedOutDir ? relative(resolvedRootDir, resolvedOutDir).split(sep).join("/") : undefined;
  const dirExcludes = ["node_modules", "dist"];
  if (outRel && outRel !== "" && !outRel.startsWith("..")) {
    dirExcludes.push(outRel);
  }
  const session = cache?.programSession ?? await acquireIncrementalProgramSession(rootDir, "project");
  if (cache) cache.programSession = session;
  const diskRootNames = (await ts.sys.readDirectory(
    rootDir,
    [".ts", ".tsx"],
    dirExcludes,
    include ?? DEFAULT_INCLUDE,
  )).filter((filePath) => !isExcludedOutPath(filePath) && !isDeliveryArtifactPath(resolvedRootDir, filePath));
  const virtualRootNames: string[] = [];
  if (virtualFiles && virtualFiles.size > 0) {
    for (const rawPath of virtualFiles.keys()) {
      const absPath = resolvePath(resolvedRootDir, rawPath);
      if (
        isProjectSourcePath(absPath, resolvedRootDir)
        && /\.(?:tsx?|mts|cts)$/.test(absPath)
        && !absPath.includes("/node_modules/")
        && !absPath.includes("/dist/")
        && !isExcludedOutPath(absPath)
      ) {
        virtualRootNames.push(absPath);
      }
    }
  }
  const rootNames = virtualRootNames.length > 0
    ? [...new Set([...diskRootNames, ...virtualRootNames])].sort()
    : diskRootNames;
  const tsChangedPaths = changedPaths?.filter((path) => /\.(?:tsx?|mts|cts)$/.test(path));
  const update = await session.update(rootNames, tsChangedPaths, virtualFiles);
  const program = update.program;
  const checker = program.getTypeChecker();
  const sourceFiles = program.getSourceFiles()
    .filter((sf) =>
      !sf.isDeclarationFile &&
      !sf.fileName.includes("/node_modules/") &&
      !sf.fileName.includes("/dist/") &&
      !isExcludedOutPath(sf.fileName) &&
      !isDeliveryArtifactPath(resolvedRootDir, sf.fileName) &&
      isProjectSourceFile(sf, rootDir),
    )
    .sort((a, b) => a.fileName.localeCompare(b.fileName));

  const currentFileHashes = new Map<string, string>();
  for (const sf of sourceFiles) {
    currentFileHashes.set(sourcePath(rootDir, sf.fileName), sha256Hex(sf.getFullText()));
  }
  const changedFiles = new Set<string>();
  let hasStructuralFileSetChange = false;
  if (cache) {
    const hadPreviousFiles = cache.fileHashes.size > 0;
    for (const [file, hash] of currentFileHashes.entries()) {
      const prev = cache.fileHashes.get(file);
      if (prev !== hash) {
        changedFiles.add(file);
        if (hadPreviousFiles && prev === undefined) hasStructuralFileSetChange = true;
      }
    }
    for (const file of cache.fileHashes.keys()) {
      if (!currentFileHashes.has(file)) {
        changedFiles.add(file);
        hasStructuralFileSetChange = true;
      }
    }
  }

  const ctx: AnalysisContext = {
    rootDir,
    program,
    checker,
    tokensByName: new Map(),
    classesByName: new Map(),
    variablesByName: new Map(),
    moduleHandlerFiles: new Map(),
    infraResources: new Map(),
    infraResourceClasses: new Map(),
    routeSchemas: new Map(),
    routeSchemaSkips: new Map(),
    routeReturnProvenance: new Map(),
    routeSchemaAttempted: new Set(),
    diagnostics: [],
    effectOptions: {
      ...DEFAULT_EFFECT_ANALYSIS_OPTIONS,
      requireTaggedErrorTypes: effectOptions.requireTaggedErrorTypes ?? DEFAULT_EFFECT_ANALYSIS_OPTIONS.requireTaggedErrorTypes,
      requireExactDependencyTypes: effectOptions.requireExactDependencyTypes ?? DEFAULT_EFFECT_ANALYSIS_OPTIONS.requireExactDependencyTypes,
      requireTimeoutForDependencies: effectOptions.requireTimeoutForDependencies ?? DEFAULT_EFFECT_ANALYSIS_OPTIONS.requireTimeoutForDependencies,
      forbidDirectRuntimeExecution: effectOptions.forbidDirectRuntimeExecution ?? DEFAULT_EFFECT_ANALYSIS_OPTIONS.forbidDirectRuntimeExecution,
      forbidDirectThrows: effectOptions.forbidDirectThrows ?? DEFAULT_EFFECT_ANALYSIS_OPTIONS.requireRetryPolicy !== undefined
        ? (effectOptions.forbidDirectThrows ?? DEFAULT_EFFECT_ANALYSIS_OPTIONS.forbidDirectThrows)
        : (effectOptions.forbidDirectThrows ?? DEFAULT_EFFECT_ANALYSIS_OPTIONS.forbidDirectThrows),
      requireRetryPolicy: effectOptions.requireRetryPolicy ?? DEFAULT_EFFECT_ANALYSIS_OPTIONS.requireRetryPolicy,
    },
  };

  const nativeTraitFiles = new Map<string, Set<string>>();
  for (const diagnostic of (await session.getDiagnostics())) {
    ctx.diagnostics.push(toCompilerDiagnostic(diagnostic, rootDir));
  }
  for (const trait of session.getTraits()) {
    const kinds = nativeTraitFiles.get(trait.file) ?? new Set<string>();
    kinds.add(trait.kind);
    nativeTraitFiles.set(trait.file, kinds);
  }

  const fileAnalysisCache = cache ? (cache.fileAnalysisByFile ??= new Map()) : undefined;
  for (const sf of sourceFiles) {
    const rel = sourcePath(rootDir, sf.fileName);
    const fileHash = currentFileHashes.get(rel)!;
    const cachedFile = fileAnalysisCache?.get(rel);
    if (
      cachedFile
      && cachedFile.hash === fileHash
      && cachedFile.forbidDirectRuntimeExecution === ctx.effectOptions.forbidDirectRuntimeExecution
    ) {
      ctx.diagnostics.push(...cloneDiagnostics(cachedFile.diagnostics));
    } else {
      const diagStart = ctx.diagnostics.length;
      if (ctx.effectOptions.forbidDirectRuntimeExecution) {
        scanEffectRuntimeEscapes(sf, ctx);
      }
      if (!/\.(?:test|spec)\.[cm]?tsx?$/.test(sf.fileName)) {
        ctx.diagnostics.push(...(await scanRuntimeDi(sf, rel)));
      }
      fileAnalysisCache?.set(rel, {
        hash: fileHash,
        forbidDirectRuntimeExecution: ctx.effectOptions.forbidDirectRuntimeExecution,
        diagnostics: cloneDiagnostics(ctx.diagnostics.slice(diagStart)),
      });
    }
    indexFile(sf, ctx);
  }
  if (fileAnalysisCache) {
    for (const file of [...fileAnalysisCache.keys()]) {
      if (!currentFileHashes.has(file)) fileAnalysisCache.delete(file);
    }
  }

  const fileImportsCache = cache ? (cache.fileImportsByFile ??= new Map()) : undefined;
  if (hasStructuralFileSetChange) {
    fileImportsCache?.clear();
  }
  const localImportsByFile = await buildProjectFileImportGraph(
    sourceFiles,
    currentFileHashes,
    ctx,
    fileImportsCache,
  );

  // First pass: Discover all module candidates (@Module class / defineModule calls), register names first
  // so that imports can resolve module class references to module names.
  interface ModuleCandidate {
    node: ClassDeclaration | VariableDeclaration;
    options: ObjectLiteralExpression;
    className: string;
    file: string;
    line: number;
  }
  const candidates: ModuleCandidate[] = [];
  for (const sf of sourceFiles) {
    const traits = nativeTraitFiles.get(sf.fileName);
    if (!cache || traits?.has("module")) {
      for (const cls of sf.statements.filter(ts.isClassDeclaration)) {
        const moduleDec = findDecorator(cls, "Module");
        if (!moduleDec) continue;
        const options = decoratorObjectArg(moduleDec);
        if (!options) continue;
        candidates.push({
          node: cls,
          options,
          className: cls.name?.text ?? "<anonymous>",
          file: sf.fileName,
          line: lineOf(cls),
        });
      }
    }
    if (!cache || traits?.has("defineModule") || traits?.has("defineFeatureSlice")) {
      for (const call of descendantsOfKind<CallExpression>(sf, ts.isCallExpression)) {
        if (!["defineModule", "defineFeatureSlice"].includes(nodeText(call.expression))) continue;
        const parent = call.parent;
        if (!parent || !ts.isVariableDeclaration(parent)) continue;
        const arg = call.arguments[0];
        if (!arg || !ts.isObjectLiteralExpression(arg)) continue;
        candidates.push({
          node: parent,
          options: arg,
          className: variableName(parent),
          file: sf.fileName,
          line: lineOf(parent),
        });
      }
    }
  }
  const nameByNode = new Map<AstNode, string>();
  for (const c of candidates) {
    nameByNode.set(c.node, stringLiteralProp(c.options, "name") ?? c.className);
  }

  let modules: ModuleNode[] = [];
  let reusedModules: string[] = [];
  let reanalyzedModules: string[] = [];

  if (cache) {
    const modulesToKeep = new Map<string, CachedModuleEntry>();
    const finalModules: ModuleNode[] = [];
    const finalDiagnostics: Diagnostic[] = [...ctx.diagnostics];
    const affectedModuleNames = (cache.dependencyGraph && typeof cache.dependencyGraph.getAffectedModules === "function")
      ? new Set<string>(cache.dependencyGraph.getAffectedModules(Array.from(changedFiles)))
      : new Set<string>();

    const dirtyModules = new Set<string>(affectedModuleNames);
    for (const [modName, entry] of cache.modules.entries()) {
      const hasChangedFile = entry.ownedFiles.some((f) => changedFiles.has(f));
      const moduleFileExists = currentFileHashes.has(entry.module.file);
      if (hasChangedFile || !moduleFileExists || entry.handlerFiles === undefined || entry.routeSchemas === undefined) {
        dirtyModules.add(modName);
      }
    }
    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const [modName, entry] of cache.modules.entries()) {
        if (dirtyModules.has(modName)) continue;
        if (entry.module.imports.some((imp) => dirtyModules.has(imp))) {
          dirtyModules.add(modName);
          propagated = true;
        }
      }
    }

    for (const [modName, entry] of cache.modules.entries()) {
      if (!dirtyModules.has(modName) && entry.handlerFiles !== undefined && entry.routeSchemas !== undefined) {
        modulesToKeep.set(modName, entry);
        reusedModules.push(modName);
        finalModules.push(entry.module);
        ctx.moduleHandlerFiles.set(modName, entry.handlerFiles);
        for (const [schemaKey, schemaValue] of Object.entries(entry.routeSchemas)) {
          ctx.routeSchemas.set(schemaKey, schemaValue);
        }
        for (const [skipKey, skipReason] of Object.entries(entry.routeSchemaSkips ?? {})) {
          ctx.routeSchemaSkips.set(skipKey, skipReason);
        }
        for (const [provKey, provNode] of Object.entries(entry.routeReturnProvenance ?? {})) {
          ctx.routeReturnProvenance.set(provKey, provNode);
        }
        if (entry.diagnostics) finalDiagnostics.push(...cloneDiagnostics(entry.diagnostics));
      }
    }

    for (const c of candidates) {
      const modName = nameByNode.get(c.node) ?? c.className;
      if (modulesToKeep.has(modName)) {
        continue;
      }
      const diagBefore = ctx.diagnostics.length;
      const parsed = (await parseModule(c, nameByNode, ctx));
      const moduleDiagnostics = cloneDiagnostics(ctx.diagnostics.slice(diagBefore));

      const ownedFiles = await collectModuleSourceClosure(parsed, ctx, localImportsByFile);

      const fileHashes: Record<string, string> = {};
      for (const f of ownedFiles) {
        fileHashes[f] = currentFileHashes.get(f) ?? "";
      }

      cache.modules.set(parsed.name, {
        module: parsed,
        handlerFiles: ctx.moduleHandlerFiles.get(parsed.name) ?? [],
        routeSchemas: collectModuleRouteSchemas(parsed, ctx.routeSchemas),
        routeSchemaSkips: collectModuleRouteSchemaSkips(parsed, ctx.routeSchemaSkips),
        routeReturnProvenance: collectModuleRouteReturnProvenance(parsed, ctx.routeReturnProvenance),
        ownedFiles: [...ownedFiles],
        fileHashes,
        diagnostics: moduleDiagnostics,
      });
      reanalyzedModules.push(parsed.name);
      finalModules.push(parsed);
      finalDiagnostics.push(...cloneDiagnostics(moduleDiagnostics));
    }

    for (const modName of [...cache.modules.keys()]) {
      if (!modulesToKeep.has(modName) && !reanalyzedModules.includes(modName)) {
        cache.modules.delete(modName);
      }
    }

    cache.fileHashes = currentFileHashes;
    cache.lastStats = { reusedModules, reanalyzedModules };
    ctx.diagnostics = finalDiagnostics;
    modules = finalModules;
  } else {
    modules = (await ts.asyncMap(candidates, async (c) => (await parseModule(c, nameByNode, ctx))));
  }
  modules.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

  // Auto-collect standalone @Injectable({ providedIn: 'root' }) services
  // standalone @Controller({ standalone: true }) controllers,
  // and standalone @Command({ standalone: true }) commands.
  const allRegisteredClasses = new Set<string>();
  const allRegisteredControllers = new Set<string>();
  const allRegisteredCommands = new Set<string>();
  for (const m of modules) {
    for (const p of m.providers) {
      if (p.useClass) allRegisteredClasses.add(p.useClass);
      if (p.kind === "class") allRegisteredClasses.add(p.token);
    }
    for (const c of m.controllers) {
      allRegisteredControllers.add(c.className);
    }
    for (const cmd of m.commands) {
      allRegisteredCommands.add(cmd.className);
    }
  }
  const rootProviders: ProviderNode[] = [];
  const standaloneControllers: ControllerNode[] = [];
  const standaloneCommands: CommandNode[] = [];
  const standaloneResourceNames = new Set(modules.find((module) => module.name === "root" || module.name === "app")?.resources ?? []);

  for (const [name, classInfo] of ctx.classesByName.entries()) {
    if (!allRegisteredClasses.has(name)) {
      const injectable = (await parseInjectableOptions(classInfo.decl, ctx));
      if (injectable?.providedIn === "root") {
        const { deps, dependencyOptions, optionalDeps, selfDeps, skipSelfDeps, hostDeps, functionalInjects, missing } = await classDeps(classInfo.decl, ctx);
        const rootHeritage = await extractClassHeritageContract(classInfo.decl, ctx);
        const file = sourcePath(ctx.rootDir, classInfo.file);
        const line = lineOf(classInfo.decl);
        if (missing) warn(ctx, "missing-deps", `root provider ${name} 的部分构造依赖无法静态解析`, file, line);
        rootProviders.push({
          token: name, tokenKind: "class", kind: "class", useClass: name,
          scope: injectable.scope ?? "application", deps,
          ...(dependencyOptions.length > 0 ? { dependencyOptions } : {}),
          ...(optionalDeps.length > 0 ? { optionalDeps } : {}),
          ...(selfDeps.length > 0 ? { selfDeps } : {}),
          ...(skipSelfDeps.length > 0 ? { skipSelfDeps } : {}),
          ...(hostDeps.length > 0 ? { hostDeps } : {}),
          ...(functionalInjects.length > 0 ? { functionalInjects } : {}),
          providedIn: "root",
          ...(injectable.experimental ? { experimental: injectable.experimental } : {}),
          ...(injectable.internal ? { internal: injectable.internal } : {}),
          ...(hasDestroyHook(classInfo.decl) ? { hasOnDestroy: true } : {}),
          ...(hasInitHook(classInfo.decl) ? { hasOnInit: true } : {}),
          ...rootHeritage,
          exported: true,
          file,
          line,
          importPath: modulePath(ctx.rootDir, classInfo.file),
        });
      }
    }

    if (!allRegisteredControllers.has(name)) {
      const controllerDec = findDecorator(classInfo.decl, "Controller");
      if (controllerDec) {
        const arg = decoratorArguments(controllerDec)[0];
        const isStandalone = arg && ts.isObjectLiteralExpression(arg) && booleanProp(arg, "standalone");
        if (isStandalone) {
          const ctrl = (await parseController(classInfo.decl, ctx));
          if (ctrl) standaloneControllers.push(ctrl);
        }
      }
    }

    if (!allRegisteredCommands.has(name)) {
      const commandDec = findDecorator(classInfo.decl, "Command");
      if (commandDec) {
        const meta = decoratorObjectArg(commandDec);
        if (meta && booleanProp(meta, "standalone")) {
          const permission = stringLiteralProp(meta, "permission");
          const rpc = checkedRpc(meta, ctx);
          const branches = checkedBranches(meta, ctx);
          const branchesFallback = checkedBranchesFallback(meta, ctx);
          const audit = stringLiteralProp(meta, "audit");
          const experimental = stringLiteralProp(meta, "experimental")?.trim() || extractJsDocExperimentalTag(classInfo.decl);
          const standaloneName = stringLiteralProp(meta, "name") ?? classInfo.decl.name?.text ?? name;
          const standaloneUses = (await parseInfraResourceUseRefs(
            infraResourceProp(meta, "uses", ctx),
            ctx,
            `command ${standaloneName}`,
            sourcePath(ctx.rootDir, classInfo.file),
            lineOf(classInfo.decl),
          ));
          rejectUndeclaredResourceUses(standaloneUses, standaloneResourceNames, ctx,
            `command ${standaloneName}`, sourcePath(ctx.rootDir, classInfo.file), lineOf(classInfo.decl));
          const inheritedCmdAspects = await collectInheritedClassAspects(classInfo.decl, ctx);
          const ownCmdAspects = await parseAspectRefs(
            getProp(meta, "aspects"),
            ctx,
            `command ${classInfo.decl.name?.text ?? name}`,
          );
          const standaloneContracts = await parseInlineContracts(
            getProp(meta, "contracts"),
            ctx,
            `command ${classInfo.decl.name?.text ?? name}`,
          );
          const standaloneSuppress = parseSuppressDiagnostics(
            getProp(meta, "suppressDiagnostics"),
            ctx,
            `command ${classInfo.decl.name?.text ?? name}`,
          );
          const standaloneSchemas = await parseCommandSchemaOptions(
            meta,
            `command ${standaloneName}`,
            ctx,
          );
          const standaloneHeritage = await extractClassHeritageContract(classInfo.decl, ctx);
          const standaloneInternal = extractInternalVisibilityFromClass(classInfo.decl);
          standaloneCommands.push({
            className: classInfo.decl.name?.text ?? name, name: standaloneName,
            file: sourcePath(ctx.rootDir, classInfo.file), line: lineOf(classInfo.decl),
            ...standaloneHeritage, ...standaloneSchemas,
            ...(permission === undefined ? {} : { permission }),
            ...(rpc === undefined ? {} : { rpc }),
            ...(branches === undefined ? {} : { branches }),
            ...(branchesFallback === undefined ? {} : { branchesFallback }),
            transaction: checkedCommandMode(meta, "transaction", ctx, classInfo.decl.name?.text ?? name) ?? "none",
            ...(audit === undefined ? {} : { audit }),
            idempotency: checkedCommandMode(meta, "idempotency", ctx, classInfo.decl.name?.text ?? name) ?? "none",
            standalone: true,
            ...(standaloneUses.length > 0 ? { uses: standaloneUses } : {}),
            ...(standaloneContracts.length > 0 ? { contracts: standaloneContracts } : {}),
            ...(standaloneSuppress.length > 0 ? { suppressDiagnostics: standaloneSuppress } : {}),
            ...(experimental ? { experimental } : {}),
            ...(standaloneInternal ? { internal: standaloneInternal } : {}),
            aspects: [...inheritedCmdAspects, ...ownCmdAspects],
          });
        }
      }
    }
  }

  for (const [name, tokenInfo] of ctx.tokensByName.entries()) {
    if (tokenInfo.providedIn === "root" && !allRegisteredClasses.has(name)) {
      rootProviders.push({
        token: name,
        tokenKind: "injection-token",
        kind: "factory",
        scope: tokenInfo.scope ?? "application",
        deps: [],
        providedIn: "root",
        exported: true,
        file: sourcePath(ctx.rootDir, tokenInfo.file),
        line: tokenInfo.line ?? 1,
        importPath: modulePath(ctx.rootDir, tokenInfo.file),
      });
    }
  }

  if (rootProviders.length > 0 || standaloneControllers.length > 0 || standaloneCommands.length > 0) {
    const existingRoot = modules.find((m) => m.name === "root" || m.name === "app");
    if (existingRoot) {
      modules = modules.map((module) => module === existingRoot ? {
        ...module,
        controllers: [...module.controllers, ...standaloneControllers],
        commands: [...module.commands, ...standaloneCommands],
      } : module);
      if (rootProviders.length) {
        // Root defaults must initialize independently of the app's feature imports.
        // Merging them into AppModule creates a hidden feature -> app -> feature cycle.
        let rootName = "root";
        while (modules.some(module => module.name === rootName)) rootName = "_" + rootName;
        modules.unshift({ name: rootName, className: "SupaCloudRootProviders", file: rootProviders[0]!.file,
          line: 1, imports: [], providers: rootProviders, controllers: [], commands: [], queries: [],
          exports: rootProviders.map(provider => provider.token) });
      }
    } else {
      const fallbackFile = rootProviders[0]?.file ?? standaloneControllers[0]?.file ?? "root.ts";
      modules.unshift({
        name: "root",
        className: "RootModule",
        file: fallbackFile,
        line: 1,
        imports: [],
        providers: rootProviders,
        controllers: standaloneControllers,
        commands: standaloneCommands,
        queries: [],
        exports: rootProviders.map((p) => p.token),
      });
    }
  }

  const governedClasses = modules.flatMap((module) => module.commands.flatMap((command) => {
    const declaration = ctx.classesByName.get(command.className)?.decl;
    if (!declaration) return [];
    const rpcGoverned = command.rpc !== undefined || (
      (command.branches?.length ?? 0) > 0
      && command.branchesFallback !== "command"
      && command.branches!.every((branch) => typeof branch.rpc === "string" && branch.rpc.length > 0)
    );
    return [{
      declaration,
      name: command.name,
      ...(command.rpc === undefined ? {} : { rpc: command.rpc }),
      ...(rpcGoverned ? { rpcGoverned: true } : {}),
    }];
  }));
  const boundRoutes = new Map<ts.MethodDeclaration, string>();
  const boundRouteSignatureItems: string[] = [];
  for (const module of modules) for (const controller of module.controllers) {
    const declaration = ctx.classesByName.get(controller.className)?.decl;
    for (const route of controller.routes) {
      const command = module.commands.find((item) => item.className === route.command || item.name === route.command);
      const method = declaration?.members.find((item): item is ts.MethodDeclaration =>
        ts.isMethodDeclaration(item) && propertyName(item.name) === route.handler);
      if (command && method) {
        boundRoutes.set(method, command.name);
        boundRouteSignatureItems.push(
          `${module.name}:${controller.file}:${controller.className}:${route.method}:${route.path}:${route.handler}:${command.name}`,
        );
      }
    }
  }
  const commandBoundarySignature = sha256Hex(JSON.stringify({
    commands: governedClasses
      .map((item) => {
        const declFile = sourcePath(rootDir, item.declaration.getSourceFile().fileName);
        return [
          declFile,
          currentFileHashes.get(declFile) ?? "",
          item.name,
          item.declaration.name?.text ?? "",
          item.rpc ?? "",
          Boolean(item.rpcGoverned),
        ] as const;
      })
      .sort(([aFile, , aName], [bFile, , bName]) => aFile.localeCompare(bFile) || aName.localeCompare(bName)),
    boundRoutes: boundRouteSignatureItems.sort(),
  }));
  const closureHashes = computeFileClosureHashes(localImportsByFile);
  const commandBoundaryCache = cache ? (cache.commandBoundaryByFile ??= new Map()) : undefined;
  for (const source of sourceFiles) {
    if (!/\.(?:test|spec)\.[cm]?tsx?$/.test(source.fileName)) {
      const rel = sourcePath(rootDir, source.fileName);
      const closureHash = closureHashes.get(rel) ?? "";
      const cachedBoundary = commandBoundaryCache?.get(rel);
      if (
        cachedBoundary
        && cachedBoundary.closureHash === closureHash
        && cachedBoundary.signature === commandBoundarySignature
      ) {
        ctx.diagnostics.push(...cloneDiagnostics(cachedBoundary.diagnostics));
      } else {
        const boundaryDiagnostics = await scanCommandBoundaries(source, rel, checker, governedClasses, boundRoutes);
        commandBoundaryCache?.set(rel, {
          closureHash,
          signature: commandBoundarySignature,
          diagnostics: cloneDiagnostics(boundaryDiagnostics),
        });
        ctx.diagnostics.push(...boundaryDiagnostics);
      }
    }
  }
  if (commandBoundaryCache) {
    for (const file of [...commandBoundaryCache.keys()]) {
      if (!currentFileHashes.has(file)) commandBoundaryCache.delete(file);
    }
  }

  const providedTokens = new Set(
    modules.flatMap((m) => m.providers.map((p) => p.token)),
  );
  const referenced = new Set<string>();
  for (const m of modules) {
    for (const p of m.providers) p.deps.forEach((d) => referenced.add(d));
    for (const c of m.controllers) {
      c.deps.forEach((d) => referenced.add(d));
      for (const r of c.routes) {
        for (const asp of r.aspects ?? []) (asp.deps ?? []).forEach((d) => referenced.add(d));
      }
    }
    for (const asp of m.aspects ?? []) (asp.deps ?? []).forEach((d) => referenced.add(d));
    for (const cmd of m.commands) {
      for (const asp of cmd.aspects ?? []) (asp.deps ?? []).forEach((d) => referenced.add(d));
    }
    for (const job of m.jobs ?? []) {
      for (const asp of job.aspects ?? []) (asp.deps ?? []).forEach((d) => referenced.add(d));
    }
  }
  const externalTokens = [...referenced]
    .filter((token) => !providedTokens.has(token))
    .sort();

  const tokenNames: Record<string, string> = {};
  for (const info of ctx.tokensByName.values()) {
    if (info.stringName) tokenNames[info.name] = info.stringName;
  }

  const resources = [...ctx.infraResources.values()].sort((a, b) => a.name.localeCompare(b.name, "en"));
  const resourceUses: ResourceUseNode[] = [];
  for (const module of modules) {
    const resourceClassOf = (resource: string): string => ctx.infraResourceClasses.get(resource)?.name?.text ?? resource;
    for (const command of module.commands) {
      for (const use of command.uses ?? []) {
        resourceUses.push({
          module: module.name,
          command: command.name,
          resource: use.resource,
          resourceClass: resourceClassOf(use.resource),
          operations: [...use.operations],
        });
      }
    }
    for (const job of module.jobs ?? []) {
      for (const use of job.uses ?? []) {
        resourceUses.push({
          module: module.name,
          job: job.name,
          resource: use.resource,
          resourceClass: resourceClassOf(use.resource),
          operations: [...use.operations],
        });
      }
    }
  }
  resourceUses.sort((left, right) =>
    left.module.localeCompare(right.module, "en")
    || (left.command ?? left.job ?? "").localeCompare(right.command ?? right.job ?? "", "en")
    || (left.command === undefined ? "job" : "command").localeCompare(right.command === undefined ? "job" : "command", "en")
    || left.resource.localeCompare(right.resource, "en"),
  );

  return {
    modules,
    externalTokens,
    ...(resources.length > 0 ? { resources } : {}),
    ...(resourceUses.length > 0 ? { resourceUses } : {}),
    diagnostics: ctx.diagnostics.map(withDiagnosticMetadata),
    tokenNames,
    ...(ctx.routeSchemas.size > 0 ? { routeSchemas: Object.fromEntries(ctx.routeSchemas) } : {}),
    ...(ctx.routeSchemaSkips.size > 0 ? { routeSchemaSkips: Object.fromEntries(ctx.routeSchemaSkips) } : {}),
    ...(ctx.routeReturnProvenance.size > 0 ? { routeReturnProvenance: Object.fromEntries(ctx.routeReturnProvenance) } : {}),
    moduleHandlerFiles: Object.fromEntries(ctx.moduleHandlerFiles),
    ...(cache ? { cacheStats: { reusedModules, reanalyzedModules } } : {}),
  };
}

/**
 * A module's semantic inputs include imported tokens, schemas, factories, and
 * transitive local imports, not only the declaration files of its providers.
 * Keeping this closure in the cache prevents shared source edits from being
 * incorrectly treated as cache hits.
 */
async function collectModuleSourceClosure(
  module: ModuleNode,
  ctx: AnalysisContext,
  localImportsByFile?: ReadonlyMap<string, CachedFileImportsEntry>,
): Promise<Set<string>> {
  const seeds = new Set<string>();
  const addRelativeModule = (path: string | undefined): void => {
    if (!path) return;
    const withExtension = /\.(tsx?|mts|cts|js)$/.test(path) ? path : `${path}.ts`;
    seeds.add(resolveSourcePath(ctx.rootDir, withExtension));
  };

  addRelativeModule(module.file);
  if (module.featureSpec?.file) addRelativeModule(module.featureSpec.file);
  for (const aspect of module.aspects ?? []) addRelativeModule(aspect.file ?? aspect.importPath);
  for (const weave of module.fabric?.weave ?? []) {
    if (weave.aspect.from.startsWith("./") || weave.aspect.from.startsWith("../")) {
      addRelativeModule(weave.aspect.from.replace(/^\.\//, ""));
    }
    for (const req of weave.requires ?? []) {
      if (req.from.startsWith("./") || req.from.startsWith("../")) {
        addRelativeModule(req.from.replace(/^\.\//, ""));
      }
    }
  }
  for (const provider of module.providers) {
    addRelativeModule(provider.importPath);
    addRelativeModule(provider.file);
  }
  for (const controller of module.controllers) {
    addRelativeModule(controller.importPath);
    addRelativeModule(controller.file);
    for (const weave of controller.fabric?.weave ?? []) {
      if (weave.aspect.from.startsWith("./") || weave.aspect.from.startsWith("../")) {
        addRelativeModule(weave.aspect.from.replace(/^\.\//, ""));
      }
      for (const req of weave.requires ?? []) {
        if (req.from.startsWith("./") || req.from.startsWith("../")) {
          addRelativeModule(req.from.replace(/^\.\//, ""));
        }
      }
    }
    for (const schemaImport of Object.values(controller.schemaImports ?? {})) {
      addRelativeModule(schemaImport);
    }
    for (const route of controller.routes) {
      for (const aspect of route.aspects ?? []) addRelativeModule(aspect.file ?? aspect.importPath);
    }
  }
  for (const command of module.commands) {
    addRelativeModule(command.file);
    for (const schemaImport of Object.values(command.schemaImports ?? {})) {
      addRelativeModule(schemaImport);
    }
    for (const aspect of command.aspects ?? []) addRelativeModule(aspect.file ?? aspect.importPath);
  }
  for (const job of module.jobs ?? []) {
    addRelativeModule(job.file);
    for (const schemaImport of Object.values(job.schemaImports ?? {})) {
      addRelativeModule(schemaImport);
    }
    for (const aspect of job.aspects ?? []) addRelativeModule(aspect.file ?? aspect.importPath);
  }

  const ownedFiles = new Set<string>();
  const queue = [...seeds];
  const enqueued = new Set<string>(seeds);
  let head = 0;
  while (head < queue.length) {
    const fileName = queue[head++];
    if (!fileName) continue;
    const sourceFile = ctx.program.getSourceFile(fileName);
    if (!sourceFile || sourceFile.isDeclarationFile || !isProjectSourceFile(sourceFile, ctx.rootDir)) continue;
    const relativeFile = sourcePath(ctx.rootDir, sourceFile.fileName);
    if (ownedFiles.has(relativeFile)) continue;
    ownedFiles.add(relativeFile);

    const cachedEntry = localImportsByFile?.get(relativeFile);
    if (cachedEntry) {
      for (const importedRel of cachedEntry.imports) {
        const absImported = resolveSourcePath(ctx.rootDir, importedRel);
        if (!enqueued.has(absImported)) {
          enqueued.add(absImported);
          queue.push(absImported);
        }
      }
      continue;
    }

    for (const moduleName of extractModuleSpecifiers(sourceFile)) {
      const resolved = (await ctx.program.resolveModuleName(moduleName, sourceFile.fileName)).resolvedModule?.resolvedFileName;
      if (resolved && isProjectSourcePath(resolved, ctx.rootDir) && !enqueued.has(resolved)) {
        enqueued.add(resolved);
        queue.push(resolved);
      }
    }
  }
  return ownedFiles;
}

function resolveSourcePath(rootDir: string, file: string): string {
  const normalized = file.replace(/\\/g, "/");
  return resolvePath(rootDir, normalized);
}


function isProjectSourceFile(sourceFile: SourceFile, rootDir: string): boolean {
  return isProjectSourcePath(sourceFile.fileName, rootDir)
    && /\.(tsx?|mts|cts)$/.test(sourceFile.fileName);
}

/** Indexes InjectionToken variables and class declarations in the file. */
function indexFile(sf: SourceFile, ctx: AnalysisContext): void {
  for (const cls of sf.statements.filter(ts.isClassDeclaration)) {
    const name = cls.name?.text;
    if (name && !ctx.classesByName.has(name)) {
      ctx.classesByName.set(name, { name, decl: cls, file: sf.fileName });
    }
    if (name) indexInfraResource(cls, name, sf, ctx);
  }
  for (const statement of sf.statements.filter(ts.isVariableStatement)) {
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && !ctx.variablesByName.has(decl.name.text)) {
        ctx.variablesByName.set(decl.name.text, decl);
      }
      const info = parseTokenVariable(decl, sf.fileName);
      if (info && !ctx.tokensByName.has(info.name)) {
        ctx.tokensByName.set(info.name, info);
      }
    }
  }
}

/** Parses `const X = new InjectionToken("name", { scope })` variable declaration. */
function parseTokenVariable(decl: VariableDeclaration, file: string): TokenInfo | undefined {
  const init = decl.initializer;
  if (!init || !ts.isNewExpression(init)) return undefined;
  if (nodeText(init.expression) !== "InjectionToken") return undefined;
  const [nameArg, optionsArg] = init.arguments ?? [];
  const info: TokenInfo = { name: variableName(decl), file, line: lineOf(decl) };
  if (nameArg && ts.isStringLiteral(nameArg)) {
    info.stringName = nameArg.text;
  }
  if (optionsArg && ts.isObjectLiteralExpression(optionsArg)) {
    const scope = stringLiteralProp(optionsArg, "scope");
    if (scope && isScope(scope)) {
      info.scope = scope;
    }
    const providedIn = stringLiteralProp(optionsArg, "providedIn");
    if (providedIn === "root") {
      info.providedIn = "root";
    }
    const factory = getProp(optionsArg, "factory");
    if (factory) {
      info.hasFactory = true;
    }
  }
  return info;
}

async function parseModule(
  candidate: { node: AstNode; options: ObjectLiteralExpression; className: string; file: string; line: number },
  nameByNode: Map<AstNode, string>,
  ctx: AnalysisContext,
): Promise<ModuleNode> {
  const { options, className, file, line } = candidate;
  const name = nameByNode.get(candidate.node) ?? className;
  const featureSpec = (await parseFeatureSpec(getProp(options, "spec"), ctx));

  const tags = arrayProp(options, "tags")
    .map((el) => (ts.isStringLiteral(el) ? el.text : nodeText(el).replace(/['"]/g, "")))
    .filter(Boolean);
  const experimental = stringLiteralProp(options, "experimental")?.trim() || extractJsDocExperimentalTag(candidate.node);
  const allowExperimental = (await ts.asyncMap(arrayProp(options, "allowExperimental"), async (el) => {
    if (ts.isStringLiteral(el)) return el.text.trim();
    const unwrapped = unwrapForwardRef(el);
    if (ts.isIdentifier(unwrapped)) {
      const decl = (await resolveDeclaration(unwrapped, ctx))[0];
      if (decl) {
        const known = nameByNode.get(decl);
        if (known) return known;
        if (ts.isClassDeclaration(decl)) {
          const modDec = findDecorator(decl, "Module");
          const modOpts = modDec && decoratorObjectArg(modDec);
          const modName = modOpts && stringLiteralProp(modOpts, "name");
          return modName ?? decl.name?.text ?? unwrapped.text;
        }
        if (ts.isVariableDeclaration(decl)) return variableName(decl);
        if (ts.isFunctionDeclaration(decl) && decl.name) return decl.name.text;
      }
      return unwrapped.text;
    }
    return "";
  })).filter(Boolean);
  const aspects = (await parseAspectRefs(
    getProp(options, "aspects"),
    ctx,
    `module ${name}`,
  ));
  const moduleSuppressDiagnostics = parseSuppressDiagnostics(
    getProp(options, "suppressDiagnostics"),
    ctx,
    `module ${name}`,
  );
  const fabric = await parseModuleFabric(
    getProp(options, "fabric"),
    name,
    file,
    nameByNode,
    ctx,
  );
  const moduleResourceNames = (await parseModuleInfraResources(
    infraResourceProp(options, "resources", ctx), ctx, `module ${name}`, sourcePath(ctx.rootDir, file), line,
  ));

  const imports = (await ts.asyncMap(arrayProp(options, "imports"), async (el) => {
      const unwrapped = unwrapForwardRef(el);
      const decl = ts.isIdentifier(unwrapped) ? (await resolveDeclaration(unwrapped, ctx))[0] : undefined;
      if (decl) {
        const known = nameByNode.get(decl);
        if (known) return known;
        if (ts.isClassDeclaration(decl)) {
          const dec = findDecorator(decl, "Module");
          const decOptions = dec && decoratorObjectArg(dec);
          const decName = decOptions && stringLiteralProp(decOptions, "name");
          return decName ?? decl.name?.text ?? nodeText(el);
        }
        if (ts.isVariableDeclaration(decl)) return variableName(decl);
      }
      return nodeText(el);
    }))
    .filter((v, i, arr) => arr.indexOf(v) === i);

  const exports = (await ts.asyncMap(arrayProp(options, "exports"), async (el) => (await tokenNameOf(el, ctx)).name));
  const exportsSet = new Set(exports);

  const providers: ProviderNode[] = [];
  for (const el of (await expandProviderExpressions(arrayProp(options, "providers"), ctx))) {
    const parsedProviders = (await parseFunctionalProvider(el, exportsSet, ctx));
    if (parsedProviders) {
      providers.push(...parsedProviders);
      continue;
    }
    if (ts.isCallExpression(el)) {
      const helper = nodeText(el.expression).split(".").pop() ?? nodeText(el.expression);
      warn(
        ctx,
        "unsupported-provider-helper",
        `无法静态展开 provider helper '${helper}'；请改用显式 Provider 或实现编译器支持的 helper`,
        sourcePath(ctx.rootDir, el.getSourceFile().fileName),
        lineOf(el),
      );
      continue;
    }
    const provider = (await parseProvider(el, exportsSet, ctx));
    if (provider) providers.push(provider);
  }
  for (const el of arrayProp(options, "jobs")) {
    if (!ts.isIdentifier(el)) continue;
    const decl = (await resolveDeclaration(el, ctx))[0];
    if (!decl || !ts.isClassDeclaration(decl)) continue;
    const className = decl.name?.text ?? el.text;
    const registeredProvider = providers.find((provider) =>
      provider.token === className || provider.useClass === className,
    );
    if (registeredProvider) continue;
    const deps = (await classDeps(decl, ctx));
    const injectable = (await parseInjectableOptions(decl, ctx));
    const jobProvInternal = injectable?.internal ?? extractInternalVisibilityFromClass(decl);
    const jobProvHeritage = await extractClassHeritageContract(decl, ctx);
    const scope = injectable?.scope ?? "job";
    providers.push({
      token: className, tokenKind: "class", kind: "class", useClass: className, scope,
      deps: deps.deps, dependencyOptions: deps.dependencyOptions,
      ...(deps.optionalDeps.length > 0 ? { optionalDeps: deps.optionalDeps } : {}),
      ...(deps.selfDeps.length > 0 ? { selfDeps: deps.selfDeps } : {}),
      ...(deps.skipSelfDeps.length > 0 ? { skipSelfDeps: deps.skipSelfDeps } : {}),
      ...(deps.hostDeps.length > 0 ? { hostDeps: deps.hostDeps } : {}),
      ...(deps.functionalInjects.length > 0 ? { functionalInjects: deps.functionalInjects } : {}),
      ...((injectable?.experimental ?? extractJsDocExperimentalTag(decl)) ? { experimental: injectable?.experimental ?? extractJsDocExperimentalTag(decl)! } : {}),
      ...(jobProvInternal ? { internal: jobProvInternal } : {}),
      ...(hasDestroyHook(decl) ? { hasOnDestroy: true } : {}),
      ...(hasInitHook(decl) ? { hasOnInit: true } : {}),
      ...jobProvHeritage,
      exported: exportsSet.has(className),
      file: sourcePath(ctx.rootDir, decl.getSourceFile().fileName),
      line: lineOf(decl),
      importPath: modulePath(ctx.rootDir, decl.getSourceFile().fileName),
    });
  }

  const controllers: ControllerNode[] = [];
  for (const el of arrayProp(options, "controllers")) {
    const controller = (await parseController(el, ctx, providers));
    if (controller) controllers.push(controller);
  }

  // @Command/@Job/@Query: providers (bare class or useClass) + decorated classes
  // in commands/jobs/queries arrays.
  const handlerClasses: ClassDeclaration[] = [];
  const seenHandlers = new Set<string>();
  const collectHandler = async (expr: Expression) => {
    if (!ts.isIdentifier(expr)) return;
    const decl = (await resolveDeclaration(expr, ctx))[0];
    if (decl && ts.isClassDeclaration(decl) && !seenHandlers.has(decl.name?.text ?? "")) {
      seenHandlers.add(decl.name?.text ?? "");
      handlerClasses.push(decl);
    }
  };
  for (const el of arrayProp(options, "providers")) {
    if (ts.isIdentifier(el)) (await collectHandler(el));
    if (ts.isObjectLiteralExpression(el)) {
      const useClass = getProp(el, "useClass");
      if (useClass) (await collectHandler(useClass));
    }
  }
  (await ts.asyncForEach(arrayProp(options, "commands"), collectHandler));
  (await ts.asyncForEach(arrayProp(options, "jobs"), collectHandler));
  (await ts.asyncForEach(arrayProp(options, "queries"), collectHandler));
  ctx.moduleHandlerFiles.set(name, [...new Set(
    [...handlerClasses].map((cls) => sourcePath(ctx.rootDir, cls.getSourceFile().fileName)),
  )].sort());

  const commands: CommandNode[] = [];
  const jobs: JobNode[] = [];
  const queries: QueryNode[] = [];
  for (const cls of handlerClasses) {
    const commandDec = findDecorator(cls, "Command");
    if (commandDec) {
      const meta = decoratorObjectArg(commandDec);
      if (meta) {
        const inheritedCmdAspects = await collectInheritedClassAspects(cls, ctx);
        const ownCmdAspects = (await parseAspectRefs(
          getProp(meta, "aspects"),
          ctx,
          `command ${cls.name?.text ?? "<anonymous>"}`,
        ));
        const aspects = [...inheritedCmdAspects, ...ownCmdAspects];
        const skipAspects = parseSkipAspects(
          getProp(meta, "skipAspects"),
          ctx,
          `command ${cls.name?.text ?? "<anonymous>"}`,
        );
        const cmdContracts = await parseInlineContracts(
          getProp(meta, "contracts"),
          ctx,
          `command ${cls.name?.text ?? "<anonymous>"}`,
        );
        const cmdSuppressDiagnostics = parseSuppressDiagnostics(
          getProp(meta, "suppressDiagnostics"),
          ctx,
          `command ${cls.name?.text ?? "<anonymous>"}`,
        );
        const cmdFile = sourcePath(ctx.rootDir, cls.getSourceFile().fileName);
        const cmdRebac = parseRequirePermissionDecorator(cls, cmdFile);
        const permission = stringLiteralProp(meta, "permission") ?? cmdRebac?.permission;
        const rpc = checkedRpc(meta, ctx);
        const branches = checkedBranches(meta, ctx);
        const branchesFallback = checkedBranchesFallback(meta, ctx);
        const audit = stringLiteralProp(meta, "audit");
        const cmdExperimental = stringLiteralProp(meta, "experimental")?.trim() || extractJsDocExperimentalTag(cls);
        const commandName = stringLiteralProp(meta, "name") ?? cls.name?.text ?? "<anonymous>";
        const cmdSchemas = await parseCommandSchemaOptions(meta, `command ${commandName}`, ctx);
        const uses = (await parseInfraResourceUseRefs(
          infraResourceProp(meta, "uses", ctx),
          ctx,
          `command ${commandName}`,
          cmdFile,
          lineOf(cls),
        ));
        rejectUndeclaredResourceUses(uses, moduleResourceNames, ctx, `command ${commandName}`, cmdFile, lineOf(cls));
        const tenantScope = commandModeProp(meta, "tenantScope");
        const cmdHeritage = await extractClassHeritageContract(cls, ctx);
        const cmdInternal = extractInternalVisibilityFromClass(cls);
        commands.push({
          className: cls.name?.text ?? "<anonymous>", name: commandName, file: cmdFile, line: lineOf(cls),
          ...cmdHeritage, ...cmdSchemas,
          ...(permission === undefined ? {} : { permission }),
          ...(rpc === undefined ? {} : { rpc }),
          ...(branches === undefined ? {} : { branches }),
          ...(branchesFallback === undefined ? {} : { branchesFallback }),
          transaction: checkedCommandMode(meta, "transaction", ctx, cls.name?.text ?? "<anonymous>") ?? "none",
          ...(audit === undefined ? {} : { audit }),
          idempotency: checkedCommandMode(meta, "idempotency", ctx, cls.name?.text ?? "<anonymous>") ?? "none",
          ...(tenantScope === undefined ? {} : { tenantScope }),
          ...(booleanProp(meta, "standalone") ? { standalone: true } : {}),
          ...(uses.length > 0 ? { uses } : {}),
          ...(aspects.length > 0 ? { aspects } : {}),
          ...(cmdContracts.length > 0 ? { contracts: cmdContracts } : {}),
          ...(skipAspects.length > 0 ? { skipAspects } : {}),
          ...(cmdSuppressDiagnostics.length > 0 ? { suppressDiagnostics: cmdSuppressDiagnostics } : {}),
          ...(cmdRebac ? { rebac: cmdRebac } : {}),
          ...(cmdExperimental ? { experimental: cmdExperimental } : {}),
          ...(cmdInternal ? { internal: cmdInternal } : {}),
        });
      }
    }
    const jobDec = findDecorator(cls, "Job");
    if (jobDec) {
      const meta = decoratorObjectArg(jobDec);
      if (meta) {
        const injectable = (await parseInjectableOptions(cls, ctx));
        const className = cls.name?.text ?? "<anonymous>";
        const provider = providers.find((candidate) =>
          candidate.token === className || candidate.useClass === className,
        );
        const scope = provider?.scope ?? injectable?.scope ?? "job";
        if (scope === "request") {
          ctx.diagnostics.push({
            severity: "error",
            code: "invalid-job-scope",
            message: `job ${className} 不能使用 request scope；Job 只能使用 application 或 job scope`,
            file: sourcePath(ctx.rootDir, cls.getSourceFile().fileName),
            line: lineOf(cls),
            suggestion: "移除 request scope，或改用 application/job scope。",
            errorCode: "SC4007",
            docsUrl: "https://supacloud.dev/errors/SC4007",
          });
        }
        const inheritedJobAspects = await collectInheritedClassAspects(cls, ctx);
        const ownJobAspects = (await parseAspectRefs(
          getProp(meta, "aspects"),
          ctx,
          `job ${className}`,
        ));
        const aspects = [...inheritedJobAspects, ...ownJobAspects];
        const skipAspects = parseSkipAspects(
          getProp(meta, "skipAspects"),
          ctx,
          `job ${className}`,
        );
        const jobContracts = await parseInlineContracts(
          getProp(meta, "contracts"),
          ctx,
          `job ${className}`,
        );
        const jobSuppressDiagnostics = parseSuppressDiagnostics(
          getProp(meta, "suppressDiagnostics"),
          ctx,
          `job ${className}`,
        );
        const jobExperimental = stringLiteralProp(meta, "experimental")?.trim() || extractJsDocExperimentalTag(cls);
        const contract = (await parseJobOptions(meta, className, ctx));
        const jobUses = (await parseInfraResourceUseRefs(
          infraResourceProp(meta, "uses", ctx),
          ctx,
          `job ${stringLiteralProp(meta, "name") ?? className}`,
          sourcePath(ctx.rootDir, cls.getSourceFile().fileName),
          lineOf(cls),
        ));
        rejectUndeclaredResourceUses(jobUses, moduleResourceNames, ctx, `job ${stringLiteralProp(meta, "name") ?? className}`, sourcePath(ctx.rootDir, cls.getSourceFile().fileName), lineOf(cls));
        const tenantScope = commandModeProp(meta, "tenantScope");
        const parseScheduleObj = (obj: ObjectLiteralExpression | undefined): JobScheduleNode | undefined => {
          if (!obj) return undefined;
          const cron = stringLiteralProp(obj, "cron");
          if (!cron) return undefined;
          const slug = stringLiteralProp(obj, "slug");
          const methodRaw = stringLiteralProp(obj, "method");
          const method = methodRaw === "GET" || methodRaw === "POST" ? methodRaw : undefined;
          const overlapRaw = stringLiteralProp(obj, "overlapPolicy");
          const overlapPolicy = overlapRaw === "skip" || overlapRaw === "buffer_one" || overlapRaw === "allow" ? overlapRaw : undefined;
          const maxAttempts = parseJobInteger(obj, "maxAttempts", 1, 10, `job ${className} schedule`, ctx, "invalid-job-attempts", "SC4016");
          const timeoutSeconds = parseJobInteger(obj, "timeoutSeconds", 1, 300, `job ${className} schedule`, ctx, "invalid-job-timeout", "SC4015");
          return {
            cron,
            ...(slug !== undefined ? { slug } : {}),
            ...(method !== undefined ? { method } : {}),
            ...(overlapPolicy !== undefined ? { overlapPolicy } : {}),
            ...(maxAttempts !== undefined ? { maxAttempts } : {}),
            ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
          };
        };
        const scheduleDec = findDecorator(cls, "Schedule");
        const inlineSchedProp = getProp(meta, "schedule");
        const inlineSchedObj = inlineSchedProp && ts.isObjectLiteralExpression(inlineSchedProp) ? inlineSchedProp : undefined;
        const schedule = parseScheduleObj(scheduleDec ? decoratorObjectArg(scheduleDec) : undefined) ?? parseScheduleObj(inlineSchedObj);
        const jobFile = sourcePath(ctx.rootDir, cls.getSourceFile().fileName);
        const jobRebac = parseRequirePermissionDecorator(cls, jobFile);
        const jobHeritage = await extractClassHeritageContract(cls, ctx);
        const jobInternal = injectable?.internal ?? extractInternalVisibilityFromClass(cls);
        jobs.push({
          className, name: stringLiteralProp(meta, "name") ?? className,
          serviceKey: camelName(provider?.token ?? className), scope, ...contract,
          ...(tenantScope === undefined ? {} : { tenantScope }),
          ...(jobUses.length > 0 ? { uses: jobUses } : {}),
          ...(aspects.length > 0 ? { aspects } : {}),
          ...(jobContracts.length > 0 ? { contracts: jobContracts } : {}),
          ...(skipAspects.length > 0 ? { skipAspects } : {}),
          ...(jobSuppressDiagnostics.length > 0 ? { suppressDiagnostics: jobSuppressDiagnostics } : {}),
          ...(jobRebac ? { rebac: jobRebac } : {}),
          ...(schedule !== undefined ? { schedule } : {}),
          ...(jobExperimental ? { experimental: jobExperimental } : {}),
          ...(jobInternal ? { internal: jobInternal } : {}),
          ...jobHeritage, file: jobFile, line: lineOf(cls),
        });
      }
    }
    const queryDec = findDecorator(cls, "Query");
    if (queryDec) {
      const meta = decoratorObjectArg(queryDec);
      if (meta) {
        const permission = stringLiteralProp(meta, "permission");
        const tenantScope = commandModeProp(meta, "tenantScope");
        queries.push({
          className: cls.name?.text ?? "<anonymous>",
          name: stringLiteralProp(meta, "name") ?? cls.name?.text ?? "<anonymous>",
          ...(permission === undefined ? {} : { permission }),
          ...(tenantScope === undefined ? {} : { tenantScope }),
        });
      }
    }
  }

  return {
    name,
    className,
    ...(tags.length > 0 ? { tags } : {}),
    file: sourcePath(ctx.rootDir, file),
    line,
    imports,
    providers,
    controllers,
    commands,
    jobs,
    queries,
    ...(moduleResourceNames.size > 0 ? { resources: [...moduleResourceNames].sort() } : {}),
    ...(aspects.length > 0 ? { aspects } : {}),
    ...(moduleSuppressDiagnostics.length > 0 ? { suppressDiagnostics: moduleSuppressDiagnostics } : {}),
    ...(fabric ? { fabric } : {}),
    ...(experimental ? { experimental } : {}),
    ...(allowExperimental.length > 0 ? { allowExperimental } : {}),
    exports,
    ...(featureSpec ? { featureSpec } : {}),
  };
}

const VALID_FABRIC_HTTP_METHODS = new Set<RouteNode["method"]>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

function normalizeLocalFabricSpecifier(
  rawFrom: string,
  declaringFileAbs: string,
  rootDir: string,
): string {
  if (!rawFrom.startsWith("./") && !rawFrom.startsWith("../")) {
    return rawFrom;
  }
  const baseDir = dirname(declaringFileAbs);
  for (const suffix of ["", ".ts", ".mts", ".js", ".mjs", "/index.ts", "/index.mts", "/index.js"]) {
    const candidate = resolvePath(baseDir, `${rawFrom}${suffix}`);
    if (existsSync(candidate) && isProjectSourcePath(candidate, rootDir)) {
      return `./${sourcePath(rootDir, candidate)}`;
    }
  }
  return rawFrom;
}

async function parseModuleFabric(
  input: Expression | undefined,
  moduleName: string,
  moduleFileAbs: string,
  nameByNode: Map<AstNode, string>,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
  transitiveDefaults = false,
): Promise<ModuleFabricNode | undefined> {
  if (!input || seen.has(input)) return undefined;
  seen.add(input);

  if (ts.isAsExpression(input) || ts.isSatisfiesExpression(input) || ts.isParenthesizedExpression(input)) {
    return await parseModuleFabric(input.expression, moduleName, moduleFileAbs, nameByNode, ctx, seen, transitiveDefaults);
  }
  if (ts.isIdentifier(input)) {
    const resolved = (await resolveDeclaration(input, ctx))[0];
    const decl = (resolved && ts.isVariableDeclaration(resolved) ? resolved : undefined)
      ?? ctx.variablesByName.get(input.text);
    if (
      decl
      && ts.isVariableDeclaration(decl)
      && ts.isVariableDeclarationList(decl.parent)
      && (decl.parent.flags & ts.NodeFlags.Const) !== 0
      && decl.initializer
    ) {
      return await parseModuleFabric(
        decl.initializer,
        moduleName,
        decl.getSourceFile().fileName,
        nameByNode,
        ctx,
        seen,
        transitiveDefaults,
      );
    }
  }
  if (ts.isCallExpression(input)) {
    const calleeName = nodeText(input.expression).split(".").pop();
    if (calleeName === "defineModuleFabric" && input.arguments[0]) {
      return await parseModuleFabric(input.arguments[0], moduleName, moduleFileAbs, nameByNode, ctx, seen, transitiveDefaults);
    }
    if (calleeName === "defineTransitiveModuleFabric" && input.arguments[0]) {
      return await parseModuleFabric(input.arguments[0], moduleName, moduleFileAbs, nameByNode, ctx, seen, true);
    }
  }

  const reportInvalid = (node: ts.Node, message: string, suggestion?: string): undefined => {
    ctx.diagnostics.push({
      severity: "error",
      code: "dynamic-aspect-reference",
      errorCode: "SC4010",
      docsUrl: "https://supacloud.dev/errors/SC4010",
      file: sourcePath(ctx.rootDir, node.getSourceFile().fileName),
      line: lineOf(node),
      message,
      ...(suggestion ? { suggestion } : {}),
    });
    return undefined;
  };

  if (
    !ts.isObjectLiteralExpression(input)
    || input.properties.some(
      (prop) =>
        !ts.isPropertyAssignment(prop)
        || ts.isComputedPropertyName(prop.name)
        || !["importers", "verify", "weave"].includes(propertyName(prop.name)),
    )
  ) {
    return reportInvalid(
      input,
      `module ${moduleName} 的 fabric 必须是仅包含静态属性 importers、verify、weave 的对象字面量（或 defineModuleFabric(...) 常量）`,
      "使用 defineModuleFabric({ importers: { ... }, verify: { ... }, weave: [...] }) 声明编译期模块内聚 Fabric。",
    );
  }

  const readNonEmptyStringArray = (obj: ObjectLiteralExpression, key: string, label: string): string[] | undefined => {
    const expr = getProp(obj, key);
    if (!expr) return undefined;
    if (!ts.isArrayLiteralExpression(expr) || expr.elements.length === 0) {
      reportInvalid(expr, `${label}.${key} 必须是非空静态字符串数组`);
      return undefined;
    }
    const items: string[] = [];
    for (const el of expr.elements) {
      if (!ts.isStringLiteral(el) || !el.text.trim()) {
        reportInvalid(el, `${label}.${key} 只能包含非空字符串字面量`);
        return undefined;
      }
      items.push(el.text.trim());
    }
    return items;
  };

  const readModuleRefArrayFrom = async (
    containerObj: ObjectLiteralExpression,
    key: string,
    labelPrefix: string,
  ): Promise<string[] | undefined | null> => {
    const modsExpr = getProp(containerObj, key);
    if (!modsExpr) return undefined;
    if (!ts.isArrayLiteralExpression(modsExpr) || modsExpr.elements.length === 0) {
      reportInvalid(modsExpr, `${labelPrefix}.${key} 必须是非空静态数组`);
      return null;
    }
    const list: string[] = [];
    for (const el of modsExpr.elements) {
      if (ts.isStringLiteral(el) && el.text.trim()) {
        list.push(el.text.trim());
        continue;
      }
      const unwrapped = unwrapForwardRef(el);
      if (ts.isIdentifier(unwrapped)) {
        const decl = (await resolveDeclaration(unwrapped, ctx))[0];
        const known = decl ? nameByNode.get(decl) : undefined;
        if (known) {
          list.push(known);
          continue;
        }
        if (decl && ts.isClassDeclaration(decl)) {
          const dec = findDecorator(decl, "Module");
          const decOpts = dec && decoratorObjectArg(dec);
          const decName = decOpts && stringLiteralProp(decOpts, "name");
          list.push(decName ?? decl.name?.text ?? unwrapped.text);
          continue;
        }
        if (decl && ts.isVariableDeclaration(decl)) {
          list.push(variableName(decl));
          continue;
        }
      }
      reportInvalid(el, `${labelPrefix}.${key} 项必须是模块名字符串字面量或模块标识符`);
      return null;
    }
    return list;
  };

  let importers: ModuleFabricImporterNode | undefined;
  const importersExpr = getProp(input, "importers");
  if (importersExpr) {
    if (
      !ts.isObjectLiteralExpression(importersExpr)
      || importersExpr.properties.some(
        (prop) =>
          !ts.isPropertyAssignment(prop)
          || ts.isComputedPropertyName(prop.name)
          || ![
            "onlyModules",
            "forbidModules",
            "onlyModulesWithTags",
            "forbidModulesWithTags",
            "includeTransitive",
            "message",
          ].includes(propertyName(prop.name)),
      )
    ) {
      return reportInvalid(
        importersExpr,
        `module ${moduleName} 的 fabric.importers 仅支持静态属性 onlyModules、forbidModules、onlyModulesWithTags、forbidModulesWithTags、includeTransitive、message`,
      );
    }

    const onlyModules = await readModuleRefArrayFrom(importersExpr, "onlyModules", `module ${moduleName} 的 fabric.importers`);
    if (onlyModules === null) return undefined;
    const forbidModules = await readModuleRefArrayFrom(importersExpr, "forbidModules", `module ${moduleName} 的 fabric.importers`);
    if (forbidModules === null) return undefined;

    const onlyModulesWithTags = readNonEmptyStringArray(importersExpr, "onlyModulesWithTags", `module ${moduleName} fabric.importers`);
    const forbidModulesWithTags = readNonEmptyStringArray(importersExpr, "forbidModulesWithTags", `module ${moduleName} fabric.importers`);
    const transitiveExpr = getProp(importersExpr, "includeTransitive");
    const includeTransitive = booleanProp(importersExpr, "includeTransitive");
    if (transitiveExpr !== undefined && includeTransitive === undefined) {
      return reportInvalid(transitiveExpr, `module ${moduleName} 的 fabric.importers.includeTransitive 必须是布尔字面量`);
    }
    const msgExpr = getProp(importersExpr, "message");
    if (msgExpr && (!ts.isStringLiteral(msgExpr) || !msgExpr.text.trim())) {
      return reportInvalid(msgExpr, `module ${moduleName} 的 fabric.importers.message 必须是非空字符串字面量`);
    }
    const message = stringLiteralProp(importersExpr, "message")?.trim();
    const resolvedImpTransitive = includeTransitive ?? (transitiveDefaults ? true : undefined);
    importers = {
      ...(onlyModules ? { onlyModules } : {}),
      ...(forbidModules ? { forbidModules } : {}),
      ...(onlyModulesWithTags ? { onlyModulesWithTags } : {}),
      ...(forbidModulesWithTags ? { forbidModulesWithTags } : {}),
      ...(resolvedImpTransitive !== undefined ? { includeTransitive: resolvedImpTransitive } : {}),
      ...(message ? { message } : {}),
    };
  }

  let verify: ModuleFabricVerifyNode | undefined;
  const verifyExpr = getProp(input, "verify");
  if (verifyExpr) {
    if (
      !ts.isObjectLiteralExpression(verifyExpr)
      || verifyExpr.properties.some(
        (prop) =>
          !ts.isPropertyAssignment(prop)
          || ts.isComputedPropertyName(prop.name)
          || ![
            "scope", "includeTransitive", "forbidImports", "onlyDependOnModules", "forbidDependOnModules",
            "onlyDependOnModulesWithTags", "forbidDependOnModulesWithTags", "requireCommandGovernance",
            "requireOperationAspects", "requireRebacGovernance", "requireCacheGovernance", "requireQueueGovernance",
            "forbidSyncHeavyMedia", "forbidLegacyAotPackages", "requireMonomorphicAotShapes", "codeMetrics",
            "requireImplementContracts", "syntaxPatterns", "namingConventions", "forbidControllerWriteSql",
            "forbidUnguardedMutationRoute", "severity",
          ].includes(propertyName(prop.name)),
      )
    ) {
      return reportInvalid(verifyExpr, `module ${moduleName} 的 fabric.verify 包含不支持或动态的属性`);
    }
    const scopeRaw = stringLiteralProp(verifyExpr, "scope");
    if (
      getProp(verifyExpr, "scope")
      && scopeRaw !== "module"
      && scopeRaw !== "importers"
      && scopeRaw !== "module-and-importers"
    ) {
      return reportInvalid(
        getProp(verifyExpr, "scope")!,
        `module ${moduleName} 的 fabric.verify.scope 必须是 "module" | "importers" | "module-and-importers"`,
      );
    }
    const verifyTransitiveExpr = getProp(verifyExpr, "includeTransitive");
    const verifyIncludeTransitive = booleanProp(verifyExpr, "includeTransitive");
    if (verifyTransitiveExpr !== undefined && verifyIncludeTransitive === undefined) {
      return reportInvalid(verifyTransitiveExpr, `module ${moduleName} 的 fabric.verify.includeTransitive 必须是布尔字面量`);
    }
    const severityRaw = stringLiteralProp(verifyExpr, "severity");
    if (getProp(verifyExpr, "severity") && severityRaw !== "error" && severityRaw !== "warn") {
      return reportInvalid(getProp(verifyExpr, "severity")!, `module ${moduleName} 的 fabric.verify.severity 必须是 "error" 或 "warn"`);
    }
    const forbidImports = readNonEmptyStringArray(verifyExpr, "forbidImports", `module ${moduleName} fabric.verify`);
    const onlyDependOnModules = await readModuleRefArrayFrom(verifyExpr, "onlyDependOnModules", `module ${moduleName} 的 fabric.verify`);
    if (onlyDependOnModules === null) return undefined;
    const forbidDependOnModules = await readModuleRefArrayFrom(verifyExpr, "forbidDependOnModules", `module ${moduleName} 的 fabric.verify`);
    if (forbidDependOnModules === null) return undefined;
    const onlyDependOnModulesWithTags = readNonEmptyStringArray(verifyExpr, "onlyDependOnModulesWithTags", `module ${moduleName} fabric.verify`);
    const forbidDependOnModulesWithTags = readNonEmptyStringArray(verifyExpr, "forbidDependOnModulesWithTags", `module ${moduleName} fabric.verify`);
    const forbidControllerWriteSql = booleanProp(verifyExpr, "forbidControllerWriteSql");
    const forbidUnguardedMutationRoute = booleanProp(verifyExpr, "forbidUnguardedMutationRoute");
    let requireCommandGovernance: ModuleFabricVerifyNode["requireCommandGovernance"];
    const rcgExpr = getProp(verifyExpr, "requireCommandGovernance");
    if (rcgExpr) {
      if (
        !ts.isObjectLiteralExpression(rcgExpr)
        || rcgExpr.properties.some(
          (prop) =>
            !ts.isPropertyAssignment(prop)
            || ts.isComputedPropertyName(prop.name)
            || !["requirePermission", "requireAudit", "requireIdempotency", "requireAspects"].includes(propertyName(prop.name)),
        )
      ) {
        return reportInvalid(rcgExpr, `module ${moduleName} 的 fabric.verify.requireCommandGovernance 必须是静态对象字面量`);
      }
      const requirePermission = booleanProp(rcgExpr, "requirePermission");
      const requireAudit = booleanProp(rcgExpr, "requireAudit");
      const requireIdempotency = booleanProp(rcgExpr, "requireIdempotency");
      const requireAspects = readNonEmptyStringArray(rcgExpr, "requireAspects", `module ${moduleName} fabric.verify.requireCommandGovernance`);
      requireCommandGovernance = {
        ...(requirePermission !== undefined ? { requirePermission } : {}),
        ...(requireAudit !== undefined ? { requireAudit } : {}),
        ...(requireIdempotency !== undefined ? { requireIdempotency } : {}),
        ...(requireAspects !== undefined ? { requireAspects } : {}),
      };
    }
    let requireOperationAspects: ModuleFabricVerifyNode["requireOperationAspects"];
    const roaExpr = getProp(verifyExpr, "requireOperationAspects");
    if (roaExpr) {
      if (!ts.isArrayLiteralExpression(roaExpr)) {
        return reportInvalid(roaExpr, `module ${moduleName} 的 fabric.verify.requireOperationAspects 必须是静态数组`);
      }
      const items: NonNullable<ModuleFabricVerifyNode["requireOperationAspects"]>[number][] = [];
      for (const el of roaExpr.elements) {
        if (
          !ts.isObjectLiteralExpression(el)
          || el.properties.some(
            (prop) =>
              !ts.isPropertyAssignment(prop)
              || ts.isComputedPropertyName(prop.name)
              || !["targets", "methods", "requireAspects", "requireRoles"].includes(propertyName(prop.name)),
          )
        ) {
          return reportInvalid(el, `module ${moduleName} 的 fabric.verify.requireOperationAspects 条目必须是静态对象字面量`);
        }
        const targets = readNonEmptyStringArray(el, "targets", `module ${moduleName} fabric.verify.requireOperationAspects`)
          ?.filter((t): t is AspectPolicyTarget => t === "route" || t === "command" || t === "job");
        const methods = readNonEmptyStringArray(el, "methods", `module ${moduleName} fabric.verify.requireOperationAspects`)
          ?.filter((m): m is RouteNode["method"] => VALID_FABRIC_HTTP_METHODS.has(m as RouteNode["method"]));
        const requireAspects = readNonEmptyStringArray(el, "requireAspects", `module ${moduleName} fabric.verify.requireOperationAspects`);
        const requireRoles = readNonEmptyStringArray(el, "requireRoles", `module ${moduleName} fabric.verify.requireOperationAspects`)
          ?.filter((r): r is AspectSemanticRole =>
            ["telemetry", "backpressure", "read-cache", "redaction", "timeout", "authz", "contract", "custom"].includes(r),
          );
        items.push({
          ...(targets && targets.length > 0 ? { targets } : {}),
          ...(methods && methods.length > 0 ? { methods } : {}),
          ...(requireAspects ? { requireAspects } : {}),
          ...(requireRoles && requireRoles.length > 0 ? { requireRoles } : {}),
        });
      }
      if (items.length > 0) requireOperationAspects = items;
    }
    let requireRebacGovernance: ModuleFabricVerifyNode["requireRebacGovernance"];
    const rrgExpr = getProp(verifyExpr, "requireRebacGovernance");
    if (rrgExpr) {
      if (rrgExpr.kind === ts.SyntaxKind.TrueKeyword) {
        requireRebacGovernance = true;
      } else if (rrgExpr.kind === ts.SyntaxKind.FalseKeyword) {
        requireRebacGovernance = false;
      } else if (
        ts.isObjectLiteralExpression(rrgExpr)
        && rrgExpr.properties.every(
          (prop) =>
            ts.isPropertyAssignment(prop)
            && !ts.isComputedPropertyName(prop.name)
            && ["requireCommandPermission", "requireRouteAuthzAspect", "routeMethods"].includes(propertyName(prop.name)),
        )
      ) {
        const requireCommandPermission = booleanProp(rrgExpr, "requireCommandPermission");
        const requireRouteAuthzAspect = booleanProp(rrgExpr, "requireRouteAuthzAspect");
        const routeMethods = readNonEmptyStringArray(rrgExpr, "routeMethods", `module ${moduleName} fabric.verify.requireRebacGovernance`)
          ?.filter((m): m is RouteNode["method"] => VALID_FABRIC_HTTP_METHODS.has(m as RouteNode["method"]));
        requireRebacGovernance = {
          ...(requireCommandPermission !== undefined ? { requireCommandPermission } : {}),
          ...(requireRouteAuthzAspect !== undefined ? { requireRouteAuthzAspect } : {}),
          ...(routeMethods && routeMethods.length > 0 ? { routeMethods } : {}),
        };
      } else {
        return reportInvalid(
          rrgExpr,
          `module ${moduleName} 的 fabric.verify.requireRebacGovernance 必须是布尔字面量或包含 requireCommandPermission/requireRouteAuthzAspect/routeMethods 的静态对象`,
        );
      }
    }
    let requireCacheGovernance: ModuleFabricVerifyNode["requireCacheGovernance"];
    const rcacheExpr = getProp(verifyExpr, "requireCacheGovernance");
    if (rcacheExpr) {
      if (rcacheExpr.kind === ts.SyntaxKind.TrueKeyword) {
        requireCacheGovernance = true;
      } else if (rcacheExpr.kind === ts.SyntaxKind.FalseKeyword) {
        requireCacheGovernance = false;
      } else if (
        ts.isObjectLiteralExpression(rcacheExpr)
        && rcacheExpr.properties.every(
          (prop) =>
            ts.isPropertyAssignment(prop)
            && !ts.isComputedPropertyName(prop.name)
            && ["requireTenantVary", "requireTagClosure"].includes(propertyName(prop.name)),
        )
      ) {
        const requireTenantVary = booleanProp(rcacheExpr, "requireTenantVary");
        const requireTagClosure = booleanProp(rcacheExpr, "requireTagClosure");
        requireCacheGovernance = {
          ...(requireTenantVary !== undefined ? { requireTenantVary } : {}),
          ...(requireTagClosure !== undefined ? { requireTagClosure } : {}),
        };
      } else {
        return reportInvalid(
          rcacheExpr,
          `module ${moduleName} 的 fabric.verify.requireCacheGovernance 必须是布尔字面量或包含 requireTenantVary/requireTagClosure 的静态对象`,
        );
      }
    }
    let requireQueueGovernance: ModuleFabricVerifyNode["requireQueueGovernance"];
    const rqueueExpr = getProp(verifyExpr, "requireQueueGovernance");
    if (rqueueExpr) {
      if (rqueueExpr.kind === ts.SyntaxKind.TrueKeyword) {
        requireQueueGovernance = true;
      } else if (rqueueExpr.kind === ts.SyntaxKind.FalseKeyword) {
        requireQueueGovernance = false;
      } else if (
        ts.isObjectLiteralExpression(rqueueExpr)
        && rqueueExpr.properties.every(
          (prop) =>
            ts.isPropertyAssignment(prop)
            && !ts.isComputedPropertyName(prop.name)
            && ["requireIdempotency", "requireTimeout", "requireProducerConsumerClosure", "requireRoles"].includes(propertyName(prop.name)),
        )
      ) {
        const requireIdempotency = booleanProp(rqueueExpr, "requireIdempotency");
        const requireTimeout = booleanProp(rqueueExpr, "requireTimeout");
        const requireProducerConsumerClosure = booleanProp(rqueueExpr, "requireProducerConsumerClosure");
        const requireRoles = readNonEmptyStringArray(rqueueExpr, "requireRoles", `module ${moduleName} fabric.verify.requireQueueGovernance`)
          ?.filter((r): r is AspectSemanticRole =>
            ["telemetry", "backpressure", "read-cache", "redaction", "timeout", "authz", "contract", "custom"].includes(r),
          );
        requireQueueGovernance = {
          ...(requireIdempotency !== undefined ? { requireIdempotency } : {}),
          ...(requireTimeout !== undefined ? { requireTimeout } : {}),
          ...(requireProducerConsumerClosure !== undefined ? { requireProducerConsumerClosure } : {}),
          ...(requireRoles && requireRoles.length > 0 ? { requireRoles } : {}),
        };
      } else {
        return reportInvalid(
          rqueueExpr,
          `module ${moduleName} 的 fabric.verify.requireQueueGovernance 必须是布尔字面量或包含 requireIdempotency/requireTimeout/requireProducerConsumerClosure/requireRoles 的静态对象`,
        );
      }
    }
    const forbidSyncHeavyMedia = booleanProp(verifyExpr, "forbidSyncHeavyMedia");
    const forbidLegacyAotPackages = booleanProp(verifyExpr, "forbidLegacyAotPackages");
    const requireMonomorphicAotShapes = booleanProp(verifyExpr, "requireMonomorphicAotShapes");
    let namingConventions: ModuleFabricVerifyNode["namingConventions"];
    const ncExpr = getProp(verifyExpr, "namingConventions");
    if (ncExpr) {
      if (ts.isArrayLiteralExpression(ncExpr)) {

          const ncItems: {
            readonly target: "module" | "controller" | "command" | "job" | "query" | "provider" | "permission";
            readonly pattern?: string;
            readonly prefix?: string;
            readonly suffix?: string;
          }[] = [];
        const validTargets = new Set(["module", "controller", "command", "job", "query", "provider", "permission"]);
        for (const el of ncExpr.elements) {
          if (
            !ts.isObjectLiteralExpression(el)
            || el.properties.some(
              (prop) =>
                !ts.isPropertyAssignment(prop)
                || ts.isComputedPropertyName(prop.name)
                || !["target", "pattern", "prefix", "suffix"].includes(propertyName(prop.name)),
            )
          ) {
            return reportInvalid(el, `module ${moduleName} 的 fabric.verify.namingConventions 条目必须是静态对象字面量`);
          }
          const target = stringLiteralProp(el, "target");
          if (!target || !validTargets.has(target)) {
            return reportInvalid(el, `module ${moduleName} 的 fabric.verify.namingConventions.target 非法`);
          }
          const pattern = stringLiteralProp(el, "pattern");
          const prefix = stringLiteralProp(el, "prefix");
          const suffix = stringLiteralProp(el, "suffix");
          ncItems.push({
            target: target as "module" | "controller" | "command" | "job" | "query" | "provider" | "permission",
            ...(pattern !== undefined ? { pattern } : {}),
            ...(prefix !== undefined ? { prefix } : {}),
            ...(suffix !== undefined ? { suffix } : {}),
          });
        }
        if (ncItems.length > 0) namingConventions = ncItems;
      } else if (ts.isObjectLiteralExpression(ncExpr)) {

      if (
        !ts.isObjectLiteralExpression(ncExpr)
        || ncExpr.properties.some(
          (prop) =>
            !ts.isPropertyAssignment(prop)
            || ts.isComputedPropertyName(prop.name)
            || ![
              "controllerClassPattern",
              "commandClassPattern",
              "jobClassPattern",
              "commandNamePrefixMode",
              "jobNamePrefixMode",
              "routePathPrefix",
            ].includes(propertyName(prop.name)),
        )
      ) {
        return reportInvalid(ncExpr, `module ${moduleName} 的 fabric.verify.namingConventions 必须是静态对象字面量`);
      }
      for (const patKey of ["controllerClassPattern", "commandClassPattern", "jobClassPattern"] as const) {
        const patNode = getProp(ncExpr, patKey);
        if (!patNode) continue;
        const patText = stringLiteralProp(ncExpr, patKey)?.trim();
        if (!patText) {
          return reportInvalid(patNode, `module ${moduleName} 的 fabric.verify.namingConventions.${patKey} 必须是非空正则表达式字符串字面量`);
        }
        try {
          new RegExp(patText);
        } catch {
          return reportInvalid(patNode, `module ${moduleName} 的 fabric.verify.namingConventions.${patKey} 正则表达式无效: ${patText}`);
        }
      }
      for (const modeKey of ["commandNamePrefixMode", "jobNamePrefixMode"] as const) {
        const modeNode = getProp(ncExpr, modeKey);
        if (modeNode && stringLiteralProp(ncExpr, modeKey) !== "module") {
          return reportInvalid(modeNode, `module ${moduleName} 的 fabric.verify.namingConventions.${modeKey} 仅支持 "module"`);
        }
      }
      const routePrefixNode = getProp(ncExpr, "routePathPrefix");
      const routePathPrefix = stringLiteralProp(ncExpr, "routePathPrefix")?.trim();
      if (routePrefixNode && (!routePathPrefix || !routePathPrefix.startsWith("/"))) {
        return reportInvalid(routePrefixNode, `module ${moduleName} 的 fabric.verify.namingConventions.routePathPrefix 必须是以 "/" 开头的路径前缀字符串字面量`);
      }
      const controllerClassPattern = stringLiteralProp(ncExpr, "controllerClassPattern")?.trim();
      const commandClassPattern = stringLiteralProp(ncExpr, "commandClassPattern")?.trim();
      const jobClassPattern = stringLiteralProp(ncExpr, "jobClassPattern")?.trim();
      const commandNamePrefixMode = stringLiteralProp(ncExpr, "commandNamePrefixMode");
      const jobNamePrefixMode = stringLiteralProp(ncExpr, "jobNamePrefixMode");
      namingConventions = {
        ...(controllerClassPattern ? { controllerClassPattern } : {}),
        ...(commandClassPattern ? { commandClassPattern } : {}),
        ...(jobClassPattern ? { jobClassPattern } : {}),
        ...(commandNamePrefixMode === "module" ? { commandNamePrefixMode } : {}),
        ...(jobNamePrefixMode === "module" ? { jobNamePrefixMode } : {}),
        ...(routePathPrefix ? { routePathPrefix } : {}),
      };
      } else {
        return reportInvalid(ncExpr, `module ${moduleName} 的 fabric.verify.namingConventions 必须是静态对象字面量或静态数组`);
      }
    }
    const cmExpr = getProp(verifyExpr, "codeMetrics");
    const codeMetrics = cmExpr
      ? parseCodeMetricsThresholdsAst(cmExpr, ctx, `module ${moduleName} fabric.verify.codeMetrics`)
      : undefined;
    if (cmExpr && codeMetrics === null) return undefined;
    const spExpr = getProp(verifyExpr, "syntaxPatterns");
    const syntaxPatterns = spExpr
      ? (await import("./syntax-pattern-governance")).parseSyntaxPatternsAst(spExpr, (n, msg) => { reportInvalid(n, msg); }, `module ${moduleName} fabric.verify`)
      : undefined;
    if (spExpr && syntaxPatterns === null) return undefined;
    let requireImplementContracts: ModuleFabricVerifyNode["requireImplementContracts"];
    const ricExpr = getProp(verifyExpr, "requireImplementContracts");
    if (ricExpr) {
      if (!ts.isArrayLiteralExpression(ricExpr) || ricExpr.elements.length === 0) {
        return reportInvalid(ricExpr, `module ${moduleName} 的 fabric.verify.requireImplementContracts 必须是非空静态数组`);
      }
      const ricList: Array<NonNullable<ModuleFabricVerifyNode["requireImplementContracts"]>[number]> = [];
      for (const [ricIdx, ricEl] of ricExpr.elements.entries()) {
        const ricLabel = `module ${moduleName} fabric.verify.requireImplementContracts[${ricIdx}]`;
        if (
          !ts.isObjectLiteralExpression(ricEl)
          || ricEl.properties.some(
            (prop) =>
              !ts.isPropertyAssignment(prop)
              || ts.isComputedPropertyName(prop.name)
              || !["target", "classNamePattern", "requireImplements", "requireExtends", "message"].includes(propertyName(prop.name)),
          )
        ) {
          return reportInvalid(ricEl, `${ricLabel} 必须是静态对象字面量`);
        }
        const tRaw = stringLiteralProp(ricEl, "target");
        if (tRaw !== "controller" && tRaw !== "command" && tRaw !== "job" && tRaw !== "provider") {
          return reportInvalid(ricEl, `${ricLabel}.target 必须是 "controller" | "command" | "job" | "provider"`);
        }
        const classNamePattern = stringLiteralProp(ricEl, "classNamePattern")?.trim();
        const requireImplements = readNonEmptyStringArray(ricEl, "requireImplements", ricLabel);
        const requireExtends = readNonEmptyStringArray(ricEl, "requireExtends", ricLabel);
        if (!requireImplements && !requireExtends) {
          return reportInvalid(ricEl, `${ricLabel} 必须至少声明 requireImplements 或 requireExtends 之一`);
        }
        const ricMsg = stringLiteralProp(ricEl, "message")?.trim();
        ricList.push({
          target: tRaw,
          ...(classNamePattern ? { classNamePattern } : {}),
          ...(requireImplements ? { requireImplements } : {}),
          ...(requireExtends ? { requireExtends } : {}),
          ...(ricMsg ? { message: ricMsg } : {}),
        });
      }
      requireImplementContracts = ricList;
    }
    const resolvedVerifyScope: ModuleFabricScope | undefined =
      scopeRaw === "module" || scopeRaw === "importers" || scopeRaw === "module-and-importers"
        ? scopeRaw
        : (transitiveDefaults ? "importers" : undefined);
    const resolvedVerifyTransitive = verifyIncludeTransitive ?? (transitiveDefaults ? true : undefined);
    verify = {
      ...(resolvedVerifyScope !== undefined ? { scope: resolvedVerifyScope } : {}),
      ...(resolvedVerifyTransitive !== undefined ? { includeTransitive: resolvedVerifyTransitive } : {}),
      ...(forbidImports !== undefined ? { forbidImports } : {}),
      ...(onlyDependOnModules !== undefined ? { onlyDependOnModules } : {}),
      ...(forbidDependOnModules !== undefined ? { forbidDependOnModules } : {}),
      ...(onlyDependOnModulesWithTags !== undefined ? { onlyDependOnModulesWithTags } : {}),
      ...(forbidDependOnModulesWithTags !== undefined ? { forbidDependOnModulesWithTags } : {}),
      ...(requireCommandGovernance !== undefined ? { requireCommandGovernance } : {}),
      ...(requireOperationAspects !== undefined ? { requireOperationAspects } : {}),
      ...(requireRebacGovernance !== undefined ? { requireRebacGovernance } : {}),
      ...(requireCacheGovernance !== undefined ? { requireCacheGovernance } : {}),
      ...(requireQueueGovernance !== undefined ? { requireQueueGovernance } : {}),
      ...(forbidSyncHeavyMedia !== undefined ? { forbidSyncHeavyMedia } : {}),
      ...(forbidLegacyAotPackages !== undefined ? { forbidLegacyAotPackages } : {}),
      ...(requireMonomorphicAotShapes !== undefined ? { requireMonomorphicAotShapes } : {}),
      ...(codeMetrics ? { codeMetrics } : {}),
      ...(syntaxPatterns ? { syntaxPatterns } : {}),
      ...(requireImplementContracts ? { requireImplementContracts } : {}),
      ...(namingConventions !== undefined ? { namingConventions } : {}),
      ...(forbidControllerWriteSql !== undefined ? { forbidControllerWriteSql } : {}),
      ...(forbidUnguardedMutationRoute !== undefined ? { forbidUnguardedMutationRoute } : {}),
      ...(severityRaw === "error" || severityRaw === "warn" ? { severity: severityRaw } : {}),
    };
  }

  const parseAspectSpecOrRef = async (
    aspectExpr: Expression,
    label: string,
  ): Promise<StaticAspectRefSpec | undefined> => {
    if (ts.isObjectLiteralExpression(aspectExpr)) {
      if (
        aspectExpr.properties.some(
          (prop) =>
            !ts.isPropertyAssignment(prop)
            || ts.isComputedPropertyName(prop.name)
            || !["name", "from", "args"].includes(propertyName(prop.name)),
        )
      ) {
        return reportInvalid(aspectExpr, `${label} 对象仅支持静态属性 name、from 与可选 args`);
      }
      const specName = stringLiteralProp(aspectExpr, "name")?.trim();
      const specFromRaw = stringLiteralProp(aspectExpr, "from")?.trim();
      if (!specName || !specFromRaw) {
        return reportInvalid(aspectExpr, `${label} 需要非空字符串字面量 name 和 from`);
      }
      const specFrom = normalizeLocalFabricSpecifier(specFromRaw, moduleFileAbs, ctx.rootDir);
      let args: StaticAspectJsonValue[] | undefined;
      const argsExpr = getProp(aspectExpr, "args");
      if (argsExpr) {
        if (!ts.isArrayLiteralExpression(argsExpr)) {
          return reportInvalid(argsExpr, `${label}.args 必须是编译期静态 JSON 数组字面量`);
        }
        args = [];
        for (const el of argsExpr.elements) {
          if (ts.isSpreadElement(el)) {
            return reportInvalid(el, `${label}.args 禁止使用展开表达式`);
          }
          const parsedArg = await extractStaticAspectJsonLiteral(el);
          if (!parsedArg.ok) {
            return reportInvalid(el, `${label}.args 包含非静态 JSON 字面量 (${parsedArg.reason})`);
          }
          args.push(parsedArg.value);
        }
      }
      return {
        name: specName,
        from: specFrom,
        ...(args !== undefined ? { args } : {}),
      };
    }

    const parsedRef = await parseSingleAspectElement(aspectExpr, ctx, label);
    if (!parsedRef) return undefined;
    const from = parsedRef.importModule ?? (parsedRef.file ? `./${parsedRef.file}` : undefined);
    if (!from) {
      return reportInvalid(aspectExpr, `${label} 无法解析切面来源路径`);
    }
    return {
      name: parsedRef.name,
      from,
      ...(parsedRef.factoryArgs !== undefined ? { args: parsedRef.factoryArgs } : {}),
    };
  };

  let weave: ModuleFabricWeaveNode[] | undefined;
  const weaveExpr = getProp(input, "weave");
  if (weaveExpr) {
    if (!ts.isArrayLiteralExpression(weaveExpr) || weaveExpr.elements.length === 0) {
      return reportInvalid(weaveExpr, `module ${moduleName} 的 fabric.weave 必须是非空静态数组`);
    }
    weave = [];
    for (const [wIdx, rawEntry] of weaveExpr.elements.entries()) {
      const label = `module ${moduleName} fabric.weave[${wIdx}]`;
      if (
        !ts.isObjectLiteralExpression(rawEntry)
        || rawEntry.properties.some(
          (prop) =>
            !ts.isPropertyAssignment(prop)
            || ts.isComputedPropertyName(prop.name)
            || ![
              "id",
              "scope",
              "includeTransitive",
              "target",
              "aspect",
              "operations",
              "excludeOperations",
              "implements",
              "extendsClasses",
              "httpMethods",
              "pathPrefixes",
              "operationPrefixes",
              "auth",
              "transactional",
              "streaming",
              "ifEligible",
              "before",
              "after",
              "eligibility",
              "requires",
              "conflictsWith",
              "requireTargetContract",
            ].includes(propertyName(prop.name)),
        )
      ) {
        return reportInvalid(rawEntry, `${label} 必须是静态对象字面量`);
      }
      const idRaw = stringLiteralProp(rawEntry, "id")?.trim();
      if (getProp(rawEntry, "id") && !idRaw) {
        return reportInvalid(getProp(rawEntry, "id")!, `${label}.id 必须是非空字符串字面量`);
      }
      const weaveScopeRaw = stringLiteralProp(rawEntry, "scope");
      if (
        getProp(rawEntry, "scope")
        && weaveScopeRaw !== "module"
        && weaveScopeRaw !== "importers"
        && weaveScopeRaw !== "module-and-importers"
      ) {
        return reportInvalid(
          getProp(rawEntry, "scope")!,
          `${label}.scope 必须是 "module" | "importers" | "module-and-importers"`,
        );
      }
      const weaveTransitiveExpr = getProp(rawEntry, "includeTransitive");
      const weaveIncludeTransitive = booleanProp(rawEntry, "includeTransitive");
      if (weaveTransitiveExpr !== undefined && weaveIncludeTransitive === undefined) {
        return reportInvalid(weaveTransitiveExpr, `${label}.includeTransitive 必须是布尔字面量`);
      }
      const resolvedWeaveScope: ModuleFabricScope | undefined =
        weaveScopeRaw === "module" || weaveScopeRaw === "importers" || weaveScopeRaw === "module-and-importers"
          ? weaveScopeRaw
          : (transitiveDefaults ? "importers" : undefined);
      const resolvedWeaveTransitive = weaveIncludeTransitive ?? (transitiveDefaults ? true : undefined);
      const targetRaw = stringLiteralProp(rawEntry, "target");
      if (targetRaw !== "route" && targetRaw !== "command" && targetRaw !== "job") {
        return reportInvalid(rawEntry, `${label}.target 必须是 "route" | "command" | "job"`);
      }
      const aspectExpr = getProp(rawEntry, "aspect");
      if (!aspectExpr) {
        return reportInvalid(rawEntry, `${label} 缺少必填属性 aspect`);
      }
      const aspectSpec = await parseAspectSpecOrRef(aspectExpr, `${label}.aspect`);
      if (!aspectSpec) return undefined;

      const operations = readNonEmptyStringArray(rawEntry, "operations", label);
      const excludeOperations = readNonEmptyStringArray(rawEntry, "excludeOperations", label);
      const weaveImplements = readNonEmptyStringArray(rawEntry, "implements", label);
      const weaveExtendsClasses = readNonEmptyStringArray(rawEntry, "extendsClasses", label);
      const rawHttpMethods = readNonEmptyStringArray(rawEntry, "httpMethods", label);
      if (rawHttpMethods && rawHttpMethods.some((m) => !VALID_FABRIC_HTTP_METHODS.has(m as RouteNode["method"]))) {
        return reportInvalid(getProp(rawEntry, "httpMethods")!, `${label}.httpMethods 仅支持合法大写 HTTP 方法`);
      }
      const httpMethods = rawHttpMethods as RouteNode["method"][] | undefined;
      const pathPrefixes = readNonEmptyStringArray(rawEntry, "pathPrefixes", label);
      if (pathPrefixes && pathPrefixes.some((p) => !p.startsWith("/"))) {
        return reportInvalid(getProp(rawEntry, "pathPrefixes")!, `${label}.pathPrefixes 必须以 "/" 开头`);
      }
      const operationPrefixes = readNonEmptyStringArray(rawEntry, "operationPrefixes", label);
      const rawAuth = readNonEmptyStringArray(rawEntry, "auth", label);
      if (rawAuth && rawAuth.some((a) => a !== "public" && a !== "authenticated" && a !== "permission")) {
        return reportInvalid(getProp(rawEntry, "auth")!, `${label}.auth 仅支持 "public" | "authenticated" | "permission"`);
      }
      const auth = rawAuth as RouteAuth[] | undefined;
      for (const boolKey of ["transactional", "streaming", "ifEligible"] as const) {
        if (getProp(rawEntry, boolKey) !== undefined && booleanProp(rawEntry, boolKey) === undefined) {
          return reportInvalid(getProp(rawEntry, boolKey)!, `${label}.${boolKey} 必须是布尔字面量`);
        }
      }
      const transactional = booleanProp(rawEntry, "transactional");
      const streaming = booleanProp(rawEntry, "streaming");
      const ifEligible = booleanProp(rawEntry, "ifEligible");
      const before = readNonEmptyStringArray(rawEntry, "before", label);
      const after = readNonEmptyStringArray(rawEntry, "after", label);
      const conflictsWith = readNonEmptyStringArray(rawEntry, "conflictsWith", label);

      let eligibility: AspectEligibilityConfig | undefined;
      const eligExpr = getProp(rawEntry, "eligibility");
      if (eligExpr) {
        if (!ts.isObjectLiteralExpression(eligExpr)) {
          return reportInvalid(eligExpr, `${label}.eligibility 必须是静态对象字面量`);
        }
        const rawTargets = readNonEmptyStringArray(eligExpr, "allowedTargets", `${label}.eligibility`);
        const allowedTargets = rawTargets?.filter((t): t is AspectPolicyTarget => t === "route" || t === "command" || t === "job");
        const rawMethods = readNonEmptyStringArray(eligExpr, "httpMethods", `${label}.eligibility`);
        const eligHttpMethods = rawMethods?.filter((m): m is RouteNode["method"] => VALID_FABRIC_HTTP_METHODS.has(m as RouteNode["method"]));
        const readOnlyOnly = booleanProp(eligExpr, "readOnlyOnly");
        const forbidInsideTransaction = booleanProp(eligExpr, "forbidInsideTransaction");
        const requireIdempotency = booleanProp(eligExpr, "requireIdempotency");
        const requireAuth = booleanProp(eligExpr, "requireAuth");
        const forbidStreaming = booleanProp(eligExpr, "forbidStreaming");
        const rawAllowedAuth = readNonEmptyStringArray(eligExpr, "allowedAuth", `${label}.eligibility`);
        const allowedAuth = rawAllowedAuth?.filter((a): a is RouteAuth => a === "public" || a === "authenticated" || a === "permission");
        const eligRequireTags = readNonEmptyStringArray(eligExpr, "requireModuleTags", `${label}.eligibility`);
        const eligForbidTags = readNonEmptyStringArray(eligExpr, "forbidModuleTags", `${label}.eligibility`);
        eligibility = {
          ...(allowedTargets && allowedTargets.length > 0 ? { allowedTargets } : {}),
          ...(eligHttpMethods && eligHttpMethods.length > 0 ? { httpMethods: eligHttpMethods } : {}),
          ...(readOnlyOnly !== undefined ? { readOnlyOnly } : {}),
          ...(forbidInsideTransaction !== undefined ? { forbidInsideTransaction } : {}),
          ...(requireIdempotency !== undefined ? { requireIdempotency } : {}),
          ...(requireAuth !== undefined ? { requireAuth } : {}),
          ...(forbidStreaming !== undefined ? { forbidStreaming } : {}),
          ...(allowedAuth && allowedAuth.length > 0 ? { allowedAuth } : {}),
          ...(eligRequireTags && eligRequireTags.length > 0 ? { requireModuleTags: eligRequireTags } : {}),
          ...(eligForbidTags && eligForbidTags.length > 0 ? { forbidModuleTags: eligForbidTags } : {}),
        };
      }

      let requires: StaticAspectRefSpec[] | undefined;
      const reqsExpr = getProp(rawEntry, "requires");
      if (reqsExpr) {
        if (!ts.isArrayLiteralExpression(reqsExpr) || reqsExpr.elements.length === 0) {
          return reportInvalid(reqsExpr, `${label}.requires 必须是非空静态数组`);
        }
        requires = [];
        for (const [rIdx, rEl] of reqsExpr.elements.entries()) {
          if (ts.isSpreadElement(rEl)) {
            return reportInvalid(rEl, `${label}.requires 禁止使用展开表达式`);
          }
          const reqSpec = await parseAspectSpecOrRef(rEl, `${label}.requires[${rIdx}]`);
          if (!reqSpec) return undefined;
          requires.push(reqSpec);
        }
      }

      let requireTargetContract: AspectTargetContractConfig | undefined;
      const contractExpr = getProp(rawEntry, "requireTargetContract");
      if (contractExpr) {
        if (!ts.isObjectLiteralExpression(contractExpr)) {
          return reportInvalid(contractExpr, `${label}.requireTargetContract 必须是静态对象字面量`);
        }
        const requireErrorMappings = booleanProp(contractExpr, "requireErrorMappings");
        const requireInputSchema = booleanProp(contractExpr, "requireInputSchema");
        const requireResponseSchema = booleanProp(contractExpr, "requireResponseSchema");
        const requireAudit = booleanProp(contractExpr, "requireAudit");
        const cRequireIdempotency = booleanProp(contractExpr, "requireIdempotency");
        const requireTransaction = booleanProp(contractExpr, "requireTransaction");
        const requireModuleTags = readNonEmptyStringArray(contractExpr, "requireModuleTags", `${label}.requireTargetContract`);
        const forbidPublicAuth = booleanProp(contractExpr, "forbidPublicAuth");
        const requireCacheTags = booleanProp(contractExpr, "requireCacheTags");
        const message = stringLiteralProp(contractExpr, "message")?.trim();
        requireTargetContract = {
          ...(requireErrorMappings !== undefined ? { requireErrorMappings } : {}),
          ...(requireInputSchema !== undefined ? { requireInputSchema } : {}),
          ...(requireResponseSchema !== undefined ? { requireResponseSchema } : {}),
          ...(requireAudit !== undefined ? { requireAudit } : {}),
          ...(cRequireIdempotency !== undefined ? { requireIdempotency: cRequireIdempotency } : {}),
          ...(requireTransaction !== undefined ? { requireTransaction } : {}),
          ...(requireModuleTags !== undefined ? { requireModuleTags } : {}),
          ...(forbidPublicAuth !== undefined ? { forbidPublicAuth } : {}),
          ...(requireCacheTags !== undefined ? { requireCacheTags } : {}),
          ...(message ? { message } : {}),
        };
      }

      weave.push({
        ...(idRaw ? { id: idRaw } : {}),
        ...(resolvedWeaveScope !== undefined ? { scope: resolvedWeaveScope } : {}),
        ...(resolvedWeaveTransitive !== undefined ? { includeTransitive: resolvedWeaveTransitive } : {}),
        target: targetRaw,
        aspect: aspectSpec,
        ...(operations !== undefined ? { operations } : {}),
        ...(excludeOperations !== undefined ? { excludeOperations } : {}),
        ...(weaveImplements !== undefined ? { implements: weaveImplements } : {}),
        ...(weaveExtendsClasses !== undefined ? { extendsClasses: weaveExtendsClasses } : {}),
        ...(httpMethods !== undefined ? { httpMethods } : {}),
        ...(pathPrefixes !== undefined ? { pathPrefixes } : {}),
        ...(operationPrefixes !== undefined ? { operationPrefixes } : {}),
        ...(auth !== undefined ? { auth } : {}),
        ...(transactional !== undefined ? { transactional } : {}),
        ...(streaming !== undefined ? { streaming } : {}),
        ...(ifEligible !== undefined ? { ifEligible } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
        ...(eligibility !== undefined ? { eligibility } : {}),
        ...(requires !== undefined ? { requires } : {}),
        ...(conflictsWith !== undefined ? { conflictsWith } : {}),
        ...(requireTargetContract !== undefined ? { requireTargetContract } : {}),
      });
    }
  }

  if (!importers && !verify && !weave) {
    return reportInvalid(
      input,
      `module ${moduleName} 的 fabric 必须至少声明 importers、verify 或 weave 之一`,
    );
  }

  return {
    ...(importers ? { importers } : {}),
    ...(verify ? { verify } : {}),
    ...(weave ? { weave } : {}),
  };
}

async function parseFeatureSpec(
  input: Expression | undefined,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<FeatureSpecNode | undefined> {
  if (!input) return undefined;
  if (seen.has(input)) return undefined;
  seen.add(input);
  if (ts.isIdentifier(input)) {
    const local = input.getSourceFile().statements.flatMap((statement) =>
      ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []);
    const resolved = (await resolveDeclaration(input, ctx))[0];
    const decl = (resolved && ts.isVariableDeclaration(resolved) ? resolved : undefined) ??
      ctx.variablesByName.get(input.text) ??
      local.find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === input.text) ??
      descendantsOfKind<VariableDeclaration>(input.getSourceFile(), ts.isVariableDeclaration)
        .find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === input.text);
    if (decl && ts.isVariableDeclaration(decl)) return (await parseFeatureSpec(decl.initializer, ctx, seen));
  }
  if (ts.isCallExpression(input) && nodeText(input.expression) === "defineFeatureSpec") {
    return (await parseFeatureSpec(input.arguments[0], ctx, seen));
  }
  if (ts.isAsExpression(input) || ts.isSatisfiesExpression(input) || ts.isParenthesizedExpression(input)) {
    return (await parseFeatureSpec(input.expression, ctx, seen));
  }
  const invalid = (): undefined => {
    ctx.diagnostics.push({
      severity: "error", code: "invalid-feature-spec",
      message: "Feature spec must use static name, states and transition objects.",
      file: sourcePath(ctx.rootDir, input.getSourceFile().fileName), line: lineOf(input),
    });
    return undefined;
  };
  if (!ts.isObjectLiteralExpression(input)) return invalid();
  const name = stringLiteralProp(input, "name");
  const databaseExpr = getProp(input, "database");
  const database = databaseExpr && ts.isObjectLiteralExpression(databaseExpr)
    ? parseFeatureDatabaseSource(databaseExpr)
    : undefined;
  if (databaseExpr !== undefined && database === undefined) return invalid();
  const tenantField = stringLiteralProp(input, "tenantField");
  const readPermission = stringLiteralProp(input, "readPermission");
  const requiredAdaptersExpr = getProp(input, "requiredAdapters");
  const requiredAdapterScopesExpr = getProp(input, "requiredAdapterScopes");
  const statesExpr = getProp(input, "states");
  const transitionObject = getProp(input, "transitions");
  if (!name || !statesExpr || !ts.isArrayLiteralExpression(statesExpr) ||
    statesExpr.elements.some((state) => !ts.isStringLiteral(state)) ||
    !transitionObject || !ts.isObjectLiteralExpression(transitionObject) ||
    input.properties.some((property) => !ts.isPropertyAssignment(property))) {
    return invalid();
  }
  const requiredAdapters = requiredAdaptersExpr === undefined
    ? undefined
    : ts.isArrayLiteralExpression(requiredAdaptersExpr)
      && requiredAdaptersExpr.elements.every((element) => ts.isStringLiteral(element) && element.text.trim().length > 0)
      ? requiredAdaptersExpr.elements.map((element) => (element as ts.StringLiteral).text)
      : undefined;
  if (requiredAdaptersExpr !== undefined && requiredAdapters === undefined) return invalid();
  const requiredAdapterScopes = requiredAdapterScopesExpr === undefined
    ? undefined
    : ts.isObjectLiteralExpression(requiredAdapterScopesExpr)
      && requiredAdapterScopesExpr.properties.every((property) =>
        ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name)
        && ts.isStringLiteral(property.initializer) && isScope(property.initializer.text))
      ? Object.fromEntries(requiredAdapterScopesExpr.properties.map((property) => [
        propertyName((property as ts.PropertyAssignment).name),
        (property as ts.PropertyAssignment).initializer.getText().slice(1, -1) as Scope,
      ]))
      : undefined;
  if (requiredAdapterScopesExpr !== undefined && requiredAdapterScopes === undefined) return invalid();
  const states: string[] = [];
  for (const state of statesExpr.elements) {
    if (!ts.isStringLiteral(state)) return invalid();
    states.push(state.text);
  }
  const transitions: FeatureTransitionNode[] = [];
  for (const property of transitionObject.properties) {
    if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name) ||
      !ts.isObjectLiteralExpression(property.initializer)) return invalid();
    const options = property.initializer;
    const from = stringLiteralProp(options, "from");
    const to = stringLiteralProp(options, "to");
    if (!from || !to || options.properties.some((prop) => !ts.isPropertyAssignment(prop)) ||
      ["permission", "command", "route", "routeBinding", "audit", "job"].some((key) => getProp(options, key) && !stringLiteralProp(options, key)) ||
      ["transaction", "idempotency"].some((key) => getProp(options, key) && !commandModeProp(options, key))) {
      return invalid();
    }
    const permission = stringLiteralProp(options, "permission");
    const command = stringLiteralProp(options, "command");
    const route = stringLiteralProp(options, "route");
    const routeBinding = stringLiteralProp(options, "routeBinding");
    if (routeBinding !== undefined && routeBinding !== "command" && routeBinding !== "controller") return invalid();
    const transaction = commandModeProp(options, "transaction");
    const idempotency = commandModeProp(options, "idempotency");
    const audit = stringLiteralProp(options, "audit");
    const job = stringLiteralProp(options, "job");
    const invalidateTagsExpr = getProp(options, "invalidateTags");
    const invalidateTags = invalidateTagsExpr === undefined
      ? undefined
      : ts.isArrayLiteralExpression(invalidateTagsExpr)
        && invalidateTagsExpr.elements.every((element) => ts.isStringLiteral(element) && element.text.trim().length > 0)
        ? invalidateTagsExpr.elements.map((element) => (element as ts.StringLiteral).text)
        : undefined;
    if (invalidateTagsExpr !== undefined && invalidateTags === undefined) return invalid();
    const persistenceExpr = getProp(options, "persistence");
    const persistence = persistenceExpr && ts.isObjectLiteralExpression(persistenceExpr)
      ? parseFeaturePersistence(persistenceExpr)
      : undefined;
    if (persistenceExpr && !persistence) return invalid();
    transitions.push({
      name: propertyName(property.name), from, to,
      ...(permission === undefined ? {} : { permission }),
      ...(command === undefined ? {} : { command }),
      ...(route === undefined ? {} : { route }),
      ...(routeBinding === undefined ? {} : { routeBinding }),
      ...(transaction === undefined ? {} : { transaction }),
      ...(idempotency === undefined ? {} : { idempotency }),
      ...(audit === undefined ? {} : { audit }),
      ...(job === undefined ? {} : { job }),
      ...(invalidateTags === undefined ? {} : { invalidateTags }),
      ...(persistence === undefined ? {} : { persistence }),
    });
  }
  return {
    name, states,
    ...(database === undefined ? {} : { database }),
    ...(tenantField === undefined ? {} : { tenantField }),
    ...(readPermission === undefined ? {} : { readPermission }),
    ...(requiredAdapters === undefined ? {} : { requiredAdapters }),
    ...(requiredAdapterScopes === undefined ? {} : { requiredAdapterScopes }),
    transitions,
    file: sourcePath(ctx.rootDir, input.getSourceFile().fileName), line: lineOf(input),
  };
}

function parseFeatureDatabaseSource(input: ObjectLiteralExpression): FeatureDatabaseSourceNode | undefined {
  if (input.properties.some((property) => !ts.isPropertyAssignment(property))) return undefined;
  const source = stringLiteralProp(input, "source");
  const table = stringLiteralProp(input, "table");
  const rowType = stringLiteralProp(input, "rowType");
  if (!source || !table || !rowType) return undefined;
  if (source.startsWith("/") || source.includes("\\") || source.split("/").includes("..")
    || !/^[A-Za-z0-9._/-]+$/.test(source)) return undefined;
  if (!/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(table)) return undefined;
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(rowType)) return undefined;
  return { source, table, rowType };
}

function parseFeaturePersistence(input: ObjectLiteralExpression): FeaturePersistenceNode | undefined {
  if (input.properties.some((property) => !ts.isPropertyAssignment(property))) return undefined;
  const boundary = stringLiteralProp(input, "boundary");
  const optimisticLock = commandModeProp(input, "optimisticLock");
  const versionField = stringLiteralProp(input, "versionField");
  const tenantField = stringLiteralProp(input, "tenantField");
  const stateField = stringLiteralProp(input, "stateField");
  const receipt = commandModeProp(input, "receipt");
  const reconciliation = commandModeProp(input, "reconciliation");
  if ((boundary !== "database" && boundary !== "external")
    || (optimisticLock !== "required" && optimisticLock !== "none")
    || (receipt !== "required" && receipt !== "none")
    || (reconciliation !== "required" && reconciliation !== "none")) return undefined;
  return {
    boundary, optimisticLock,
    ...(versionField === undefined ? {} : { versionField }),
    ...(tenantField === undefined ? {} : { tenantField }),
    ...(stateField === undefined ? {} : { stateField }),
    receipt, reconciliation,
  };
}

/** Resolves route options passed inline, through a const, or via defineRouteContract. */
