import { createHash } from "node:crypto";
import { relative, resolve as resolvePath, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { acquireIncrementalProgramSession, retainTypeServers } from "./program";
import type {
  ApplicationGraph,
  AspectRefNode,
  AspectSkipNode,
  CachedFileImportsEntry,
  CachedModuleEntry,
  CommandNode,
  CommandBranchNode,
  ControllerNode,
  DependencyGraphCache,
  DependencyOptions,
  Diagnostic,
  EffectErrorMappingNode,
  EffectCompilerOptions,
  EffectRouteNode,
  FeatureDatabaseSourceNode,
  FeaturePersistenceNode,
  HandlerParamNode,
  FunctionalInjectNode,
  FeatureSpecNode,
  FeatureTransitionNode,
  InfraResourceKind,
  InfraResourceNode,
  InfraResourceOperation,
  InfraResourceUseRef,
  JobIdempotency,
  JobMode,
  JobNode,
  JobScheduleNode,
  JobSchemaKind,
  ModuleNode,
  ProviderNode,
  QueryNode,
  ResourceUseNode,
  RouteNode,
  Scope,
  TokenKind,
} from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";
import { camelName, isJobContextToken, isRequestContextToken, joinRoutePaths } from "./util";
import { scanCommandBoundaries } from "./command-boundary";
import { scanRuntimeDi } from "./static-di";
import { apiOrigin } from "./api-source";
import { extractStaticSchemaFromDeclaration, routeSchemaGraphKey } from "./route-schema-aot";

const DEFAULT_INCLUDE = ["**/*.module.ts", "**/*.ts"];
const ROUTE_DECORATORS: Record<string, RouteNode["method"]> = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Patch: "PATCH",
  Delete: "DELETE",
  Head: "HEAD",
  Options: "OPTIONS",
};
const SCOPES: Scope[] = ["application", "request", "job"];
const JOB_MODES = ["task", "workflow"] as const satisfies readonly JobMode[];
const JOB_IDEMPOTENCY = ["required", "none"] as const satisfies readonly JobIdempotency[];
const JOB_TIMEOUT_MAX_SEC = 900;
const JOB_TASK_MAX_ATTEMPTS = 10;
const JOB_WORKFLOW_MAX_ATTEMPTS = 100;

const INFRA_RESOURCE_KINDS: readonly InfraResourceKind[] = ["database", "bucket", "queue", "config", "secret"];
const INFRA_RESOURCE_OPERATIONS: readonly InfraResourceOperation[] = ["read", "write", "publish", "consume"];

function isInfraResourceKind(value: string): value is InfraResourceKind {
  return INFRA_RESOURCE_KINDS.some((kind) => kind === value);
}

function isInfraResourceOperation(value: string): value is InfraResourceOperation {
  return INFRA_RESOURCE_OPERATIONS.some((operation) => operation === value);
}

const RESPONSE_STATUS_SELECTOR = /^[1-5]\d{2}$/;
const RESPONSE_STATUS_FAMILY_SELECTOR = /^[1-5](?:xx|XX)$/;

function isRouteResponseSelector(value: string): boolean {
  return value === "default"
    || RESPONSE_STATUS_SELECTOR.test(value)
    || RESPONSE_STATUS_FAMILY_SELECTOR.test(value);
}

function canonicalRouteResponseSelector(value: string): string {
  return RESPONSE_STATUS_FAMILY_SELECTOR.test(value) ? value.toUpperCase() : value;
}

function isScope(value: string): value is Scope {
  return SCOPES.some((scope) => scope === value);
}

function withDiagnosticMetadata(diagnostic: Diagnostic): Diagnostic {
  const metadata = COMPILER_DIAGNOSTIC_CODES[diagnostic.code];
  return metadata
    ? { ...diagnostic, errorCode: metadata.code, docsUrl: metadata.docsUrl }
    : diagnostic;
}

interface TokenInfo {
  /** Variable name, e.g. CASE_REPOSITORY. */
  name: string;
  /** InjectionToken string name, e.g. "supacloud.case-repository". */
  stringName?: string;
  scope?: Scope;
  providedIn?: "root";
  hasFactory?: boolean;
  file: string;
  line?: number;
}

type AstNode = ts.Node;
type CallExpression = ts.CallExpression;
type ClassDeclaration = ts.ClassDeclaration;
type Decorator = ts.Decorator;
type Expression = ts.Expression;
type Identifier = ts.Identifier;
type ObjectLiteralExpression = ts.ObjectLiteralExpression;
type ParameterDeclaration = ts.ParameterDeclaration;
type SourceFile = ts.SourceFile;
type TsSymbol = ts.Symbol;
type VariableDeclaration = ts.VariableDeclaration;

interface ClassInfo {
  name: string;
  decl: ClassDeclaration;
  file: string;
}

/** Analysis context: project-wide symbol index + diagnostics collection. */
interface AnalysisContext {
  rootDir: string;
  program: ts.Program;
  checker: ts.TypeChecker;
  tokensByName: Map<string, TokenInfo>;
  classesByName: Map<string, ClassInfo>;
  variablesByName: Map<string, VariableDeclaration>;
  moduleHandlerFiles: Map<string, string[]>;
  /** Declared infrastructure resources keyed by declaration identity. */
  infraResources: Map<ClassDeclaration, InfraResourceNode>;
  /** Logical resource name -> actual declaration, for duplicate detection and lookups. */
  infraResourceClasses: Map<string, ClassDeclaration>;
  /** Statically extracted JSON Schema / TypeBox route contracts (`${importPath}:${symbol}`). */
  routeSchemas: Map<string, Record<string, unknown>>;
  /** Skip classification for non-compiled route/job schema symbols (`${importPath}:${symbol}`). */
  routeSchemaSkips: Map<string, string>;
  /** Deduplicates AST schema extraction across routes sharing a symbol. */
  routeSchemaAttempted: Set<string>;
  diagnostics: Diagnostic[];
  effectOptions: RequiredEffectCompilerOptions;
}

interface RequiredEffectCompilerOptions {
  requireTaggedErrorTypes: boolean;
  requireExactDependencyTypes: boolean;
  requireTimeoutForDependencies: boolean;
  forbidDirectRuntimeExecution: boolean;
  forbidDirectThrows: boolean;
  requireRetryPolicy: boolean;
}

const DEFAULT_EFFECT_ANALYSIS_OPTIONS: RequiredEffectCompilerOptions = {
  requireTaggedErrorTypes: true,
  requireExactDependencyTypes: true,
  requireTimeoutForDependencies: true,
  forbidDirectRuntimeExecution: true,
  forbidDirectThrows: true,
  requireRetryPolicy: true,
};

function nodeText(node: ts.Node): string {
  return node.getText(node.getSourceFile());
}

function lineOf(node: ts.Node): number {
  const sourceFile = node.getSourceFile();
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function variableName(decl: ts.VariableDeclaration): string {
  return ts.isIdentifier(decl.name) ? decl.name.text : nodeText(decl.name);
}

function propertyName(name: ts.PropertyName | ts.BindingName): string {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return nodeText(name);
}

function parameterName(param: ts.ParameterDeclaration): string {
  return ts.isIdentifier(param.name) ? param.name.text : nodeText(param.name);
}

function decoratorsOf(node: ts.Node): readonly ts.Decorator[] {
  return ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
}

function decoratorArguments(dec: ts.Decorator): readonly ts.Expression[] {
  return ts.isCallExpression(dec.expression) ? dec.expression.arguments : [];
}

function hasMethod(cls: ts.ClassDeclaration, name: string): boolean {
  return cls.members.some((member) =>
    (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) &&
    member.name !== undefined &&
    propertyName(member.name) === name,
  );
}

function hasDestroyHook(cls: ts.ClassDeclaration): boolean {
  return hasMethod(cls, "onDestroy") || hasMethod(cls, "ngOnDestroy");
}

function hasInitHook(cls: ts.ClassDeclaration): boolean {
  return hasMethod(cls, "onInit");
}

function descendantsOfKind<T extends ts.Node>(
  root: ts.Node,
  predicate: (node: ts.Node) => node is T,
): T[] {
  const result: T[] = [];
  const visit = (node: ts.Node): void => {
    if (predicate(node)) result.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return result;
}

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
  )).filter((filePath) => !isExcludedOutPath(filePath));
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
        const file = sourcePath(ctx.rootDir, classInfo.file);
        const line = lineOf(classInfo.decl);
        if (missing) {
          warn(ctx, "missing-deps", `root provider ${name} 的部分构造依赖无法静态解析`, file, line);
        }
        rootProviders.push({
          token: name,
          tokenKind: "class",
          kind: "class",
          useClass: name,
          scope: injectable.scope ?? "application",
          deps,
          ...(dependencyOptions.length > 0 ? { dependencyOptions } : {}),
          ...(optionalDeps.length > 0 ? { optionalDeps } : {}),
          ...(selfDeps.length > 0 ? { selfDeps } : {}),
          ...(skipSelfDeps.length > 0 ? { skipSelfDeps } : {}),
          ...(hostDeps.length > 0 ? { hostDeps } : {}),
          ...(functionalInjects.length > 0 ? { functionalInjects } : {}),
          providedIn: "root",
          ...(hasDestroyHook(classInfo.decl) ? { hasOnDestroy: true } : {}),
          ...(hasInitHook(classInfo.decl) ? { hasOnInit: true } : {}),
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
          standaloneCommands.push({
            className: classInfo.decl.name?.text ?? name,
            name: standaloneName,
            ...(permission === undefined ? {} : { permission }),
            ...(rpc === undefined ? {} : { rpc }),
            ...(branches === undefined ? {} : { branches }),
            ...(branchesFallback === undefined ? {} : { branchesFallback }),
            transaction: checkedCommandMode(meta, "transaction", ctx, classInfo.decl.name?.text ?? name) ?? "none",
            ...(audit === undefined ? {} : { audit }),
            idempotency: checkedCommandMode(meta, "idempotency", ctx, classInfo.decl.name?.text ?? name) ?? "none",
            standalone: true,
            ...(standaloneUses.length > 0 ? { uses: standaloneUses } : {}),
            aspects: (await parseAspectRefs(
              getProp(meta, "aspects"),
              ctx,
              `command ${classInfo.decl.name?.text ?? name}`,
            )),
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
    for (const c of m.controllers) c.deps.forEach((d) => referenced.add(d));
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
  for (const provider of module.providers) {
    addRelativeModule(provider.importPath);
    addRelativeModule(provider.file);
  }
  for (const controller of module.controllers) {
    addRelativeModule(controller.importPath);
    addRelativeModule(controller.file);
    for (const schemaImport of Object.values(controller.schemaImports ?? {})) {
      addRelativeModule(schemaImport);
    }
    for (const route of controller.routes) {
      for (const aspect of route.aspects ?? []) addRelativeModule(aspect.file ?? aspect.importPath);
    }
  }
  for (const command of module.commands) {
    addRelativeModule(command.file);
    for (const aspect of command.aspects ?? []) addRelativeModule(aspect.file ?? aspect.importPath);
  }
  for (const job of module.jobs ?? []) {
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

function isProjectSourcePath(fileName: string, rootDir: string): boolean {
  const normalized = fileName.replace(/\\/g, "/");
  const root = rootDir.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized === root || normalized.startsWith(`${root}/`);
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
  const aspects = (await parseAspectRefs(
    getProp(options, "aspects"),
    ctx,
    `module ${name}`,
  ));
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
    const scope = injectable?.scope ?? "job";
    providers.push({
      token: className,
      tokenKind: "class",
      kind: "class",
      useClass: className,
      scope,
      deps: deps.deps,
      dependencyOptions: deps.dependencyOptions,
      ...(deps.optionalDeps.length > 0 ? { optionalDeps: deps.optionalDeps } : {}),
      ...(deps.selfDeps.length > 0 ? { selfDeps: deps.selfDeps } : {}),
      ...(deps.skipSelfDeps.length > 0 ? { skipSelfDeps: deps.skipSelfDeps } : {}),
      ...(deps.hostDeps.length > 0 ? { hostDeps: deps.hostDeps } : {}),
      ...(deps.functionalInjects.length > 0 ? { functionalInjects: deps.functionalInjects } : {}),
      ...(hasDestroyHook(decl) ? { hasOnDestroy: true } : {}),
      ...(hasInitHook(decl) ? { hasOnInit: true } : {}),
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
        const aspects = (await parseAspectRefs(
          getProp(meta, "aspects"),
          ctx,
          `command ${cls.name?.text ?? "<anonymous>"}`,
        ));
        const skipAspects = parseSkipAspects(
          getProp(meta, "skipAspects"),
          ctx,
          `command ${cls.name?.text ?? "<anonymous>"}`,
        );
        const permission = stringLiteralProp(meta, "permission");
        const rpc = checkedRpc(meta, ctx);
        const branches = checkedBranches(meta, ctx);
        const branchesFallback = checkedBranchesFallback(meta, ctx);
        const audit = stringLiteralProp(meta, "audit");
        const commandName = stringLiteralProp(meta, "name") ?? cls.name?.text ?? "<anonymous>";
        const uses = (await parseInfraResourceUseRefs(
          infraResourceProp(meta, "uses", ctx),
          ctx,
          `command ${commandName}`,
          sourcePath(ctx.rootDir, cls.getSourceFile().fileName),
          lineOf(cls),
        ));
        rejectUndeclaredResourceUses(uses, moduleResourceNames, ctx, `command ${commandName}`, sourcePath(ctx.rootDir, cls.getSourceFile().fileName), lineOf(cls));
        const tenantScope = commandModeProp(meta, "tenantScope");
        commands.push({
          className: cls.name?.text ?? "<anonymous>",
          name: commandName,
          file: sourcePath(ctx.rootDir, cls.getSourceFile().fileName),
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
          ...(skipAspects.length > 0 ? { skipAspects } : {}),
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
        const aspects = (await parseAspectRefs(
          getProp(meta, "aspects"),
          ctx,
          `job ${className}`,
        ));
        const skipAspects = parseSkipAspects(
          getProp(meta, "skipAspects"),
          ctx,
          `job ${className}`,
        );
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
        jobs.push({
          className,
          name: stringLiteralProp(meta, "name") ?? className,
          serviceKey: camelName(provider?.token ?? className),
          scope,
          ...contract,
          ...(tenantScope === undefined ? {} : { tenantScope }),
          ...(jobUses.length > 0 ? { uses: jobUses } : {}),
          ...(aspects.length > 0 ? { aspects } : {}),
          ...(skipAspects.length > 0 ? { skipAspects } : {}),
          ...(schedule !== undefined ? { schedule } : {}),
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
    exports,
    ...(featureSpec ? { featureSpec } : {}),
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
async function resolveStaticObjectLiteral(
  input: Expression | undefined,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<ObjectLiteralExpression | undefined> {
  if (!input || seen.has(input)) return undefined;
  seen.add(input);
  if (ts.isAsExpression(input) || ts.isSatisfiesExpression(input) || ts.isParenthesizedExpression(input)) {
    return (await resolveStaticObjectLiteral(input.expression, ctx, seen));
  }
  if (ts.isIdentifier(input)) {
    const declaration = (await resolveDeclaration(input, ctx)).find(ts.isVariableDeclaration);
    return declaration?.initializer
      ? (await resolveStaticObjectLiteral(declaration.initializer, ctx, seen))
      : undefined;
  }
  if (ts.isCallExpression(input)) {
    const expressionName = nodeText(input.expression);
    if (expressionName === "defineRouteContract" || expressionName.endsWith(".defineRouteContract")) {
      return (await resolveStaticObjectLiteral(input.arguments[0], ctx, seen));
    }
    return undefined;
  }
  return ts.isObjectLiteralExpression(input) ? input : undefined;
}

/** Resolves an array literal passed inline, through a const, or through `as const` / satisfies. */
async function resolveStaticArrayLiteral(
  input: Expression | undefined,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<ts.ArrayLiteralExpression | undefined> {
  if (!input || seen.has(input)) return undefined;
  seen.add(input);
  if (ts.isAsExpression(input) || ts.isSatisfiesExpression(input) || ts.isParenthesizedExpression(input)) {
    return (await resolveStaticArrayLiteral(input.expression, ctx, seen));
  }
  if (ts.isIdentifier(input)) {
    const declaration = (await resolveDeclaration(input, ctx)).find(ts.isVariableDeclaration);
    const list = declaration?.parent;
    const isConst = Boolean(list && ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0);
    return isConst && declaration?.initializer
      ? (await resolveStaticArrayLiteral(declaration.initializer, ctx, seen))
      : undefined;
  }
  return ts.isArrayLiteralExpression(input) ? input : undefined;
}

const BUILTIN_STANDARD_EFFECT_ERRORS: readonly EffectErrorMappingNode[] = [
  { tag: "AUTHENTICATION_REQUIRED", status: 401, code: "AUTHENTICATION_REQUIRED" },
  { tag: "FEATURE_CONTEXT_REQUIRED", status: 401, code: "FEATURE_CONTEXT_REQUIRED" },
  { tag: "PERMISSION_DENIED", status: 403, code: "PERMISSION_DENIED" },
  { tag: "COMMAND_REJECTED", status: 403, code: "COMMAND_REJECTED" },
  { tag: "COMMAND_INPUT_INVALID", status: 400, code: "COMMAND_INPUT_INVALID" },
  { tag: "FEATURE_NOT_FOUND", status: 404, code: "FEATURE_NOT_FOUND" },
  { tag: "VERSION_CONFLICT", status: 409, code: "VERSION_CONFLICT" },
  { tag: "FEATURE_TRANSITION_CONFLICT", status: 409, code: "FEATURE_TRANSITION_CONFLICT" },
  { tag: "COMMAND_IDEMPOTENCY_CONFLICT", status: 409, code: "COMMAND_IDEMPOTENCY_CONFLICT" },
  { tag: "FEATURE_ENTITY_RESULT_MISMATCH", status: 409, code: "FEATURE_ENTITY_RESULT_MISMATCH" },
  { tag: "FEATURE_OPERATION_RESULT_MISMATCH", status: 409, code: "FEATURE_OPERATION_RESULT_MISMATCH" },
  { tag: "COMMAND_RECEIPT_INVALID", status: 409, code: "COMMAND_RECEIPT_INVALID" },
  { tag: "PAYLOAD_TOO_LARGE", status: 413, code: "PAYLOAD_TOO_LARGE" },
  { tag: "UNSUPPORTED_MEDIA_TYPE", status: 415, code: "UNSUPPORTED_MEDIA_TYPE" },
  { tag: "COMMAND_OUTCOME_UNKNOWN", status: 503, code: "COMMAND_OUTCOME_UNKNOWN", outcomeUnknown: true },
  { tag: "COMMAND_UNAVAILABLE", status: 503, code: "COMMAND_UNAVAILABLE" },
  { tag: "FEATURE_ADAPTER_UNAVAILABLE", status: 503, code: "FEATURE_ADAPTER_UNAVAILABLE" },
];

function unwrapStaticExpression(expr: Expression): Expression {
  let current = expr;
  while (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function parseErrorMappingLiteral(
  errorExpr: Expression,
  routeHandler: string,
  file: string,
  ctx: AnalysisContext,
): EffectErrorMappingNode | undefined {
  if (!ts.isObjectLiteralExpression(errorExpr)) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorExpr),
      message: `Route ${routeHandler} effect.errors entries must be object literals.`,
    });
    return undefined;
  }
  const tag = stringLiteralProp(errorExpr, "tag");
  const code = stringLiteralProp(errorExpr, "code");
  const status = numberLiteralProp(errorExpr, "status");
  const message = stringLiteralProp(errorExpr, "message");
  const codeFromError = booleanLiteralProp(errorExpr, "codeFromError");
  const messageFromError = booleanLiteralProp(errorExpr, "messageFromError");
  const statusFromError = booleanLiteralProp(errorExpr, "statusFromError");
  const retryable = booleanLiteralProp(errorExpr, "retryable");
  const outcomeUnknown = booleanLiteralProp(errorExpr, "outcomeUnknown");
  if (invalidBooleanProp(errorExpr, "codeFromError")
    || invalidBooleanProp(errorExpr, "messageFromError")
    || invalidBooleanProp(errorExpr, "statusFromError")
    || invalidBooleanProp(errorExpr, "retryable")
    || invalidBooleanProp(errorExpr, "outcomeUnknown")) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorExpr),
      message: `Route ${routeHandler} effect.errors instance flags must be boolean literals.`,
    });
    return undefined;
  }
  if (!tag || !code || status === undefined || !Number.isInteger(status) || status < 400 || status > 599) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorExpr),
      message: `Route ${routeHandler} effect.errors entries require tag, code and an HTTP status from 400 to 599.`,
    });
    return undefined;
  }
  return {
    tag,
    code,
    status,
    ...(message === undefined ? {} : { message }),
    ...(codeFromError === undefined ? {} : { codeFromError }),
    ...(messageFromError === undefined ? {} : { messageFromError }),
    ...(statusFromError === undefined ? {} : { statusFromError }),
    ...(retryable === undefined ? {} : { retryable }),
    ...(outcomeUnknown === undefined ? {} : { outcomeUnknown }),
  };
}

async function resolveEffectErrorsExpression(
  errorsExpr: Expression,
  routeHandler: string,
  file: string,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<EffectErrorMappingNode[] | undefined> {
  if (seen.has(errorsExpr)) return undefined;
  seen.add(errorsExpr);
  const unwrapped = unwrapStaticExpression(errorsExpr);

  if (ts.isIdentifier(unwrapped)) {
    if (unwrapped.text === "STANDARD_GOVERNANCE_ERRORS" || unwrapped.text === "STANDARD_EFFECT_ERRORS") {
      return BUILTIN_STANDARD_EFFECT_ERRORS.map((entry) => ({ ...entry }));
    }
    const declaration = (await resolveDeclaration(unwrapped, ctx)).find(ts.isVariableDeclaration);
    const list = declaration?.parent;
    const isConst = Boolean(list && ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0);
    if (isConst && declaration?.initializer) {
      return resolveEffectErrorsExpression(declaration.initializer, routeHandler, file, ctx, seen);
    }
  }

  if (
    ts.isCallExpression(unwrapped)
    && ts.isIdentifier(unwrapped.expression)
    && (unwrapped.expression.text === "withStandardErrors" || unwrapped.expression.text === "mergeStandardEffectErrors")
  ) {
    if (unwrapped.arguments.length === 0) {
      return BUILTIN_STANDARD_EFFECT_ERRORS.map((entry) => ({ ...entry }));
    }
    if (unwrapped.arguments.length === 1) {
      const arg = unwrapped.arguments[0]!;
      const domainArray = await resolveStaticArrayLiteral(arg, ctx);
      if (!domainArray) {
        ctx.diagnostics.push({
          severity: "error",
          code: "invalid-effect-errors",
          errorCode: "SC3034",
          docsUrl: "https://supacloud.dev/errors/SC3034",
          file,
          line: lineOf(arg),
          message: `Route ${routeHandler} withStandardErrors(...) argument must be a static object array.`,
        });
        return undefined;
      }
      const byTag = new Map<string, EffectErrorMappingNode>();
      for (const entry of BUILTIN_STANDARD_EFFECT_ERRORS) byTag.set(entry.tag, { ...entry });
      const seenDomain = new Set<string>();
      for (const errorExpr of domainArray.elements) {
        const parsed = parseErrorMappingLiteral(errorExpr, routeHandler, file, ctx);
        if (!parsed) continue;
        if (seenDomain.has(parsed.tag)) {
          ctx.diagnostics.push({
            severity: "error",
            code: "invalid-effect-errors",
            errorCode: "SC3034",
            docsUrl: "https://supacloud.dev/errors/SC3034",
            file,
            line: lineOf(errorsExpr),
            message: `Route ${routeHandler} effect.errors must not contain duplicate tags.`,
            suggestion: "Map each tagged failure exactly once.",
          });
        }
        seenDomain.add(parsed.tag);
        byTag.set(parsed.tag, parsed);
      }
      return [...byTag.values()];
    }
  }

  const errorsArray = await resolveStaticArrayLiteral(errorsExpr, ctx);
  if (!errorsArray) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorsExpr),
      message: `Route ${routeHandler} effect.errors must be an object array or a const initialized with one.`,
    });
    return undefined;
  }

  const errors: EffectErrorMappingNode[] = [];
  for (const errorExpr of errorsArray.elements) {
    const parsed = parseErrorMappingLiteral(errorExpr, routeHandler, file, ctx);
    if (parsed) errors.push(parsed);
  }
  if (new Set(errors.map((entry) => entry.tag)).size !== errors.length) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorsExpr),
      message: `Route ${routeHandler} effect.errors must not contain duplicate tags.`,
      suggestion: "Map each tagged failure exactly once.",
    });
  }
  return errors;
}

async function routePolicyProperty(
  object: ObjectLiteralExpression,
  name: string,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<{ value?: Expression; unresolved: boolean }> {
  if (seen.has(object)) return { unresolved: true };
  const ancestry = new Set(seen).add(object);
  let result: { value?: Expression; unresolved: boolean } = { unresolved: false };
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = (await resolveStaticObjectLiteral(property.expression, ctx));
      const nested = spread ? (await routePolicyProperty(spread, name, ctx, ancestry)) : { unresolved: true };
      if (nested.unresolved || nested.value !== undefined) result = nested;
    } else if (ts.isComputedPropertyName(property.name)) {
      result = { unresolved: true };
    } else if (propertyName(property.name) === name) {
      result = ts.isPropertyAssignment(property)
        ? { value: property.initializer, unresolved: false } : { unresolved: true };
    }
  }
  return result;
}

function commandModeProp(
  object: ObjectLiteralExpression,
  name: string,
): "required" | "none" | undefined {
  const value = stringLiteralProp(object, name);
  return value === "required" || value === "none" ? value : undefined;
}

function checkedCommandMode(
  object: ObjectLiteralExpression,
  property: "transaction" | "idempotency",
  ctx: AnalysisContext,
  command: string,
): "required" | "none" | undefined {
  const expression = getProp(object, property);
  const value = commandModeProp(object, property);
  if (expression && value === undefined) {
    const file = sourcePath(ctx.rootDir, expression.getSourceFile().fileName);
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-command-mode",
      errorCode: "SC4012",
      docsUrl: "https://supacloud.dev/errors/SC4012",
      message: `${command}.${property} must be the explicit literal "required" or "none"; invalid governance cannot be disabled silently.`,
      file,
      line: lineOf(expression),
      suggestion: `Choose the intended ${property} policy explicitly; use set_command_mode with value "required" or "none".`,
      fix: {
        type: "set_command_mode",
        targetFile: file,
        command,
        property,
        expectedExpression: nodeText(expression),
      },
    });
  }
  return value;
}

function checkedRouteIdempotency(
  object: ObjectLiteralExpression,
  ctx: AnalysisContext,
  route: string,
): "required" | "none" | undefined {
  const expression = getProp(object, "idempotency");
  const value = stringLiteralProp(object, "idempotency");
  if (expression && value !== "required" && value !== "none") {
    const file = sourcePath(ctx.rootDir, expression.getSourceFile().fileName);
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-route-idempotency",
      errorCode: "SC3028",
      docsUrl: "https://supacloud.dev/errors/SC3028",
      message: `${route}.idempotency must be the explicit literal "required" or "none".`,
      file,
      line: lineOf(expression),
      suggestion: `Choose the intended idempotency policy explicitly; use "required" for replayable mutations or "none" for routes without that contract.`,
    });
  }
  return value === "required" || value === "none" ? value : undefined;
}

function checkedRouteTags(
  expression: Expression | undefined,
  ctx: AnalysisContext,
  route: string,
  property: "tags" | "invalidateTags" = "tags",
): string[] | undefined {
  if (expression === undefined) return undefined;
  const example = property === "tags" ? "tags: [\"cases.list\"]" : "invalidateTags: [\"cases.list\"]";
  if (!ts.isArrayLiteralExpression(expression)
    || expression.elements.some((element) => !ts.isStringLiteral(element) || element.text.trim().length === 0)) {
    ctx.diagnostics.push({
      severity: "error",
      code: property === "tags" ? "invalid-route-tags" : "invalid-route-invalidate-tags",
      errorCode: "SC3029",
      docsUrl: "https://supacloud.dev/errors/SC3029",
      message: `${route}.${property} must be a static array of non-empty string literals.`,
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
      suggestion: `Declare stable cache tags explicitly, for example ${example}.`,
    });
    return undefined;
  }
  const tags = expression.elements.map((element) => (element as ts.StringLiteral).text);
  if (new Set(tags).size !== tags.length) {
    ctx.diagnostics.push({
      severity: "error",
      code: property === "tags" ? "duplicate-route-tags" : "duplicate-route-invalidate-tags",
      errorCode: "SC3030",
      docsUrl: "https://supacloud.dev/errors/SC3030",
      message: `${route}.${property} must not contain duplicate values.`,
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
    });
  }
  return tags;
}

async function parseProvider(
  el: Expression,
  exportsSet: Set<string>,
  ctx: AnalysisContext,
): Promise<ProviderNode | undefined> {
  const file = sourcePath(ctx.rootDir, el.getSourceFile().fileName);
  const line = lineOf(el);

  const unwrappedEl = unwrapForwardRef(el);
  // Bare class reference -> class provider, token = class name
  if (ts.isIdentifier(unwrappedEl)) {
    const decl = (await resolveDeclaration(unwrappedEl, ctx))[0];
    const cls = decl && ts.isClassDeclaration(decl) ? decl : undefined;
    const className = cls?.name?.text ?? unwrappedEl.text;
    const { deps, dependencyOptions, optionalDeps, selfDeps, skipSelfDeps, hostDeps, functionalInjects, missing } = cls
      ? await classDeps(cls, ctx)
      : { deps: [], dependencyOptions: [], optionalDeps: [], selfDeps: [], skipSelfDeps: [], hostDeps: [], functionalInjects: [], missing: false };
    const injectable = cls ? await parseInjectableOptions(cls, ctx) : undefined;
    if (missing) {
      warn(ctx, "missing-deps", `provider ${className} 的部分构造依赖无法静态解析`, file, line);
    }
    return {
      token: className,
      tokenKind: "class",
      kind: "class",
      useClass: className,
      scope: (await resolveScope({ ...(cls ? { cls } : {}), tokenName: className }, ctx)),
      deps,
      ...(dependencyOptions.length > 0 ? { dependencyOptions } : {}),
      ...(optionalDeps.length > 0 ? { optionalDeps } : {}),
      ...(selfDeps.length > 0 ? { selfDeps } : {}),
      ...(skipSelfDeps.length > 0 ? { skipSelfDeps } : {}),
      ...(hostDeps.length > 0 ? { hostDeps } : {}),
      ...(functionalInjects.length > 0 ? { functionalInjects } : {}),
      ...(injectable?.providedIn ? { providedIn: injectable.providedIn } : {}),
      ...(cls && hasDestroyHook(cls) ? { hasOnDestroy: true } : {}),
      ...(cls && hasInitHook(cls) ? { hasOnInit: true } : {}),
      exported: exportsSet.has(className),
      file,
      line,
      ...(cls ? { importPath: modulePath(ctx.rootDir, cls.getSourceFile().fileName) } : {}),
    };
  }

  if (!ts.isObjectLiteralExpression(el)) return undefined;
  const provideExpr = getProp(el, "provide");
  if (!provideExpr) return undefined;
  const { name: token, kind: tokenKind } = (await tokenNameOf(provideExpr, ctx));
  const explicitScope = parseScopeProp(el);
  const explicitDeps = (await ts.asyncMap(arrayProp(el, "deps"), async (d) => (await tokenNameOf(d, ctx)).name));
  const multi = booleanProp(el, "multi");

  const useClassExpr = getProp(el, "useClass");
  const useValueExpr = getProp(el, "useValue");
  const useFactoryExpr = getProp(el, "useFactory");
  const useExistingExpr = getProp(el, "useExisting");

  if (useClassExpr) {
    const unwrappedClass = unwrapForwardRef(useClassExpr);
    const decl = ts.isIdentifier(unwrappedClass) ? (await resolveDeclaration(unwrappedClass, ctx))[0] : undefined;
    const cls = decl && ts.isClassDeclaration(decl) ? decl : undefined;
    const useClass = cls?.name?.text ?? nodeText(unwrappedClass);
    let deps = explicitDeps;
    let dependencyOptions: DependencyOptions[] = [];
    let optionalDeps: string[] = [];
    let selfDeps: string[] = [];
    let skipSelfDeps: string[] = [];
    let hostDeps: string[] = [];
    let functionalInjects: FunctionalInjectNode[] = [];
    if (cls) {
      const result = (await classDeps(cls, ctx));
      if (deps.length === 0) {
        deps = result.deps;
        dependencyOptions = result.dependencyOptions;
        optionalDeps = result.optionalDeps;
        selfDeps = result.selfDeps;
        skipSelfDeps = result.skipSelfDeps;
        hostDeps = result.hostDeps;
      } else {
        dependencyOptions = deps.map((_, index) => result.dependencyOptions[index] ?? {});
        optionalDeps = result.optionalDeps.filter((dep) => deps.includes(dep));
        selfDeps = result.selfDeps.filter((dep) => deps.includes(dep));
        skipSelfDeps = result.skipSelfDeps.filter((dep) => deps.includes(dep));
        hostDeps = result.hostDeps.filter((dep) => deps.includes(dep));
      }
      functionalInjects = result.functionalInjects;
      if (result.missing) {
        warn(ctx, "missing-deps", `provider ${token} (useClass ${useClass}) 的部分构造依赖无法静态解析`, file, line);
      }
    }
    const injectable = cls ? await parseInjectableOptions(cls, ctx) : undefined;
    await validateProviderCompatibility(provideExpr, useClassExpr, "class", token, ctx, file, line, multi === true);
    return {
      token,
      tokenKind,
      kind: "class",
      useClass,
      scope: (await resolveScope({
        ...(explicitScope ? { explicit: explicitScope } : {}), ...(cls ? { cls } : {}), tokenName: token,
      }, ctx)),
      deps,
      ...(dependencyOptions.length > 0 ? { dependencyOptions } : {}),
      ...(optionalDeps.length > 0 ? { optionalDeps } : {}),
      ...(selfDeps.length > 0 ? { selfDeps } : {}),
      ...(skipSelfDeps.length > 0 ? { skipSelfDeps } : {}),
      ...(hostDeps.length > 0 ? { hostDeps } : {}),
      ...(functionalInjects.length > 0 ? { functionalInjects } : {}),
      ...(multi === undefined ? {} : { multi }),
      ...(injectable?.providedIn ? { providedIn: injectable.providedIn } : {}),
      ...(cls && hasMethod(cls, "onDestroy") ? { hasOnDestroy: true } : {}),
      ...(cls && hasInitHook(cls) ? { hasOnInit: true } : {}),
      exported: exportsSet.has(token),
      file,
      line,
      ...(cls ? { importPath: modulePath(ctx.rootDir, cls.getSourceFile().fileName) } : {}),
    };
  }

  if (useValueExpr) {
    await validateProviderCompatibility(provideExpr, useValueExpr, "value", token, ctx, file, line, multi === true);
    const importPath = ts.isIdentifier(useValueExpr) ? await importPathOf(useValueExpr, ctx) : undefined;
    return {
      token,
      tokenKind,
      kind: "value",
      useValueExpr: nodeText(useValueExpr),
      scope: (await resolveScope({ ...(explicitScope ? { explicit: explicitScope } : {}), tokenName: token }, ctx)),
      deps: [],
      ...(multi === undefined ? {} : { multi }),
      exported: exportsSet.has(token),
      file,
      line,
      ...(importPath === undefined ? {} : { importPath }),
    };
  }

  if (useFactoryExpr) {
    const factoryName = ts.isIdentifier(useFactoryExpr)
      ? await (async () => {
          const decl = (await resolveDeclaration(useFactoryExpr, ctx))[0];
          return decl && (ts.isFunctionDeclaration(decl) || ts.isVariableDeclaration(decl))
            ? (ts.isFunctionDeclaration(decl) ? decl.name?.text : variableName(decl)) ?? useFactoryExpr.text
            : useFactoryExpr.text;
        })()
      : nodeText(useFactoryExpr);
    await validateProviderCompatibility(provideExpr, useFactoryExpr, "factory", token, ctx, file, line, multi === true);
    const importPath = ts.isIdentifier(useFactoryExpr) ? await importPathOf(useFactoryExpr, ctx) : undefined;
    return {
      token,
      tokenKind,
      kind: "factory",
      useFactoryName: factoryName,
      scope: (await resolveScope({ ...(explicitScope ? { explicit: explicitScope } : {}), tokenName: token }, ctx)),
      deps: explicitDeps,
      ...(multi === undefined ? {} : { multi }),
      exported: exportsSet.has(token),
      file,
      line,
      ...(importPath === undefined ? {} : { importPath }),
    };
  }

  if (useExistingExpr) {
    const target = (await tokenNameOf(useExistingExpr, ctx)).name;
    await validateProviderCompatibility(provideExpr, useExistingExpr, "existing", token, ctx, file, line, multi === true);
    return {
      token,
      tokenKind,
      kind: "existing",
      useExisting: target,
      scope: (await resolveScope({ ...(explicitScope ? { explicit: explicitScope } : {}), tokenName: token }, ctx)),
      deps: [target],
      ...(multi === undefined ? {} : { multi }),
      exported: exportsSet.has(token),
      file,
      line,
    };
  }

  return undefined;
}

/**
 * Expands Angular-style standalone provider helpers into ordinary provider
 * expressions before graph analysis. The generated application still contains
 * only direct static providers.
 */
async function expandProviderExpressions(
  expressions: readonly Expression[],
  ctx: AnalysisContext,
  seen = new Set<string>(),
): Promise<Expression[]> {
  const result: Expression[] = [];
  for (const expression of expressions) {
    if (ts.isSpreadElement(expression)) {
      result.push(...(await expandProviderExpressions([expression.expression], ctx, seen)));
      continue;
    }
    if (ts.isIdentifier(expression)) {
      const declaration = (await resolveDeclaration(expression, ctx))[0];
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        const key = `${declaration.getSourceFile().fileName}:${declaration.pos}`;
        if (seen.has(key)) continue;
        const initializer = declaration.initializer;
        if (ts.isCallExpression(initializer) && isProviderHelper(initializer, "makeEnvironmentProviders")) {
          const nested = initializer.arguments[0];
          if (nested && ts.isArrayLiteralExpression(nested)) {
            seen.add(key);
            result.push(...(await expandProviderExpressions([...nested.elements], ctx, seen)));
            seen.delete(key);
            continue;
          }
        }
      }
    }
    if (ts.isCallExpression(expression) && isProviderHelper(expression, "makeEnvironmentProviders")) {
      const nested = expression.arguments[0];
      if (nested && ts.isArrayLiteralExpression(nested)) {
        result.push(...(await expandProviderExpressions([...nested.elements], ctx, seen)));
        continue;
      }
    }
    result.push(expression);
  }
  return result;
}

function isProviderHelper(expression: ts.CallExpression, name: string): boolean {
  return nodeText(expression.expression).split(".").pop() === name;
}

async function parseFunctionalProvider(
  expression: Expression,
  exportsSet: Set<string>,
  ctx: AnalysisContext,
): Promise<ProviderNode[] | undefined> {
  if (!ts.isCallExpression(expression)) return undefined;
  const helper = nodeText(expression.expression).split(".").pop();
  const args = expression.arguments;
  const file = sourcePath(ctx.rootDir, expression.getSourceFile().fileName);
  const line = lineOf(expression);

  if (helper === "provideToken") {
    const tokenExpr = args[0];
    const valueExpr = args[1];
    if (!tokenExpr || !valueExpr) return [];
    const { name: token, kind: tokenKind } = (await tokenNameOf(tokenExpr, ctx));
    (await validateProviderCompatibility(tokenExpr, valueExpr, "value", token, ctx, file, line));
    const importPath = ts.isIdentifier(valueExpr) ? (await importPathOf(valueExpr, ctx)) : undefined;
    return [{
      token,
      tokenKind,
      kind: "value",
      useValueExpr: nodeText(valueExpr),
      scope: (await resolveScope({ tokenName: token }, ctx)),
      deps: [],
      exported: exportsSet.has(token),
      file,
      line,
      ...(importPath === undefined ? {} : { importPath }),
    }];
  }

  if (helper === "provideAppInitializer" || helper === "provideEnvironmentInitializer") {
    const initializer = args[0];
    if (!initializer) return [];
    const token = helper === "provideAppInitializer" ? "APP_INITIALIZER" : "ENVIRONMENT_INITIALIZER";
    const importPath = ts.isIdentifier(initializer) ? (await importPathOf(initializer, ctx)) : undefined;
    return [{
      token,
      tokenKind: "injection-token",
      kind: "value",
      useValueExpr: nodeText(initializer),
      scope: "application",
      deps: [],
      multi: true,
      exported: false,
      file,
      line,
      ...(importPath === undefined ? {} : { importPath }),
    }];
  }

  if (helper === "provideRouter") {
    const providers: ProviderNode[] = [];
    const routes = args[0];
    if (routes) {
      const importPath = ts.isIdentifier(routes) ? (await importPathOf(routes, ctx)) : undefined;
      providers.push({
        token: "ROUTE_CONFIG",
        tokenKind: "injection-token",
        kind: "value",
        useValueExpr: nodeText(routes),
        scope: "application",
        deps: [],
        exported: false,
        file,
        line,
        ...(importPath === undefined ? {} : { importPath }),
      });
    }
    for (const feature of args.slice(1)) {
      if (!ts.isCallExpression(feature)) continue;
      const featureName = nodeText(feature.expression).split(".").pop();
      if (featureName === "withRouterConfig" && feature.arguments[0]) {
        providers.push({
          token: "ROUTER_CONFIGURATION",
          tokenKind: "injection-token",
          kind: "value",
          useValueExpr: nodeText(feature.arguments[0]),
          scope: "application",
          deps: [],
          exported: false,
          file,
          line,
        });
      } else if (featureName === "withTitleStrategy" && feature.arguments[0]) {
        const strategy = feature.arguments[0];
        const isClass = ts.isIdentifier(strategy) && Boolean((await resolveDeclaration(strategy, ctx))
          .find((declaration) => ts.isClassDeclaration(declaration)));
        const importPath = ts.isIdentifier(strategy) ? (await importPathOf(strategy, ctx)) : undefined;
        providers.push({
          token: "TITLE_STRATEGY",
          tokenKind: "injection-token",
          kind: isClass ? "class" : "value",
          ...(isClass ? { useClass: nodeText(strategy) } : { useValueExpr: nodeText(strategy) }),
          scope: "application",
          deps: [],
          exported: false,
          file,
          line,
          ...(importPath === undefined ? {} : { importPath }),
        });
      }
    }
    return providers;
  }

  if (helper === "provideHttpClient") {
    const providers: ProviderNode[] = [{
      token: "HttpClient",
      tokenKind: "class",
      kind: "class",
      useClass: "HttpClient",
      scope: "application",
      deps: ["HTTP_CLIENT_CONFIG", "HTTP_INTERCEPTORS"],
      optionalDeps: ["HTTP_CLIENT_CONFIG", "HTTP_INTERCEPTORS"],
      exported: false,
      file,
      line,
      importModule: "@supacloud/app",
    }];
    for (const feature of args) {
      if (!ts.isCallExpression(feature)) continue;
      const featureName = nodeText(feature.expression).split(".").pop();
      if (featureName === "withInterceptors") {
        for (const interceptorArg of feature.arguments) {
          const values = ts.isArrayLiteralExpression(interceptorArg)
            ? [...interceptorArg.elements]
            : [interceptorArg];
          for (const value of values) {
            const importPath = ts.isIdentifier(value) ? (await importPathOf(value, ctx)) : undefined;
            providers.push({
              token: "HTTP_INTERCEPTORS",
              tokenKind: "injection-token",
              kind: "value",
              useValueExpr: nodeText(value),
              scope: "application",
              deps: [],
              multi: true,
              exported: false,
              file,
              line,
              ...(importPath === undefined ? {} : { importPath }),
            });
          }
        }
      } else if (featureName === "withFetch" && feature.arguments.length > 0) {
        warn(
          ctx,
          "unsupported-provider-helper",
          "provideHttpClient(withFetch(customFetch)) 需要显式声明 HTTP_CLIENT_CONFIG provider 才能保持静态生成",
          file,
          line,
        );
      }
    }
    return providers;
  }

  return undefined;
}

/**
 * Validates Angular-style provider contracts during compilation. The emitted
 * application still uses static factories and never performs runtime type
 * inspection or dynamic dependency resolution.
 */
async function validateProviderCompatibility(
  provideExpr: Expression,
  implementationExpr: Expression,
  kind: "class" | "value" | "factory" | "existing",
  tokenName: string,
  ctx: AnalysisContext,
  file: string,
  line: number,
  multi = false,
): Promise<void> {
  const contract = await providerTokenValueType(provideExpr, ctx);
  const expected = multi && contract ? ((await ctx.checker.getIndexTypeOfType(contract, ts.IndexKind.Number)) ?? contract) : contract;
  const actual = await providerImplementationType(implementationExpr, kind, ctx);
  if (!expected || !actual || isUnknownOrAny(expected) || isUnknownOrAny(actual)) return;
  if ((await ctx.checker.isTypeAssignableTo(actual, expected))) return;

  const providerKind = kind === "class" ? "useClass" : `use${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
  ctx.diagnostics.push({
    severity: "error",
    code: "provider-type-mismatch",
    message: `Provider '${tokenName}' 的 ${providerKind} 类型不满足 Token 契约：需要 ${(await ctx.checker.typeToString(expected, provideExpr))}，实际为 ${(await ctx.checker.typeToString(actual, implementationExpr))}`,
    file,
    line,
    errorCode: "SC2010",
    docsUrl: "https://supacloud.dev/errors/SC2010",
  });
}

async function providerTokenValueType(expr: Expression, ctx: AnalysisContext): Promise<ts.Type | undefined> {
  const type = (await ctx.checker.getTypeAtLocation(expr));
  const typeArguments = (await typeArgumentsOf(type, ctx));
  if (typeArguments.length > 0) return typeArguments[0];

  if (ts.isIdentifier(expr)) {
    const declaration = (await resolveDeclaration(expr, ctx))[0];
    if (declaration && ts.isClassDeclaration(declaration)) {
      return (await declaredClassType(declaration, ctx));
    }
  }
  return undefined;
}

async function providerImplementationType(
  expr: Expression,
  kind: "class" | "value" | "factory" | "existing",
  ctx: AnalysisContext,
): Promise<ts.Type | undefined> {
  if (kind === "class" || kind === "existing") {
    if (ts.isIdentifier(expr)) {
      const declaration = (await resolveDeclaration(expr, ctx))[0];
      if (declaration && ts.isClassDeclaration(declaration)) {
        return (await declaredClassType(declaration, ctx));
      }
    }
    const type = (await ctx.checker.getTypeAtLocation(expr));
    const typeArguments = (await typeArgumentsOf(type, ctx));
    return typeArguments.length > 0 ? typeArguments[0] : undefined;
  }

  if (kind === "factory") {
    const type = (await ctx.checker.getTypeAtLocation(expr));
    const signature = (await ctx.checker.getSignaturesOfType(type, ts.SignatureKind.Call))[0];
    return (await signature?.getReturnType());
  }

  return (await ctx.checker.getTypeAtLocation(expr));
}

async function declaredClassType(declaration: ClassDeclaration, ctx: AnalysisContext): Promise<ts.Type | undefined> {
  const name = declaration.name;
  if (!name) return undefined;
  const symbol = (await ctx.checker.getSymbolAtLocation(name));
  return symbol ? (await ctx.checker.getDeclaredTypeOfSymbol(symbol)) : undefined;
}

async function typeArgumentsOf(type: ts.Type, ctx: AnalysisContext): Promise<readonly ts.Type[]> {
  // TS 7 may expose an imported alias without reporting it as a type reference.
  const argumentsFromChecker = isTypeReference(type)
    ? await ctx.checker.getTypeArguments(type)
    : [];
  if (argumentsFromChecker.length > 0) return argumentsFromChecker;
  return await type.getAliasTypeArguments();
}

function isTypeReference(type: ts.Type): type is ts.TypeReference {
  return type.isTypeReference();
}

async function effectTypeArgumentsOf(
  type: ts.Type | undefined,
  ctx: AnalysisContext,
): Promise<readonly [ts.Type, ts.Type, ts.Type] | undefined> {
  if (!type) return undefined;
  const reference = isTypeReference(type) ? type : undefined;
  const target = await reference?.getTarget() ?? type;
  const symbol = (await target.getAliasSymbol()) ?? (await target.getSymbol());
  const text = (await ctx.checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation));
  if (symbol?.name !== "Effect" && !/^(?:Effect\.)?Effect</.test(text)) return undefined;
  const args = (await typeArgumentsOf(type, ctx));
  return args.length >= 3
    ? [args[0]!, args[1]!, args[2]!]
    : undefined;
}

async function effectTypeName(type: ts.Type, location: ts.Node, ctx: AnalysisContext): Promise<string> {
  return (await ctx.checker.typeToString(type, location, ts.TypeFormatFlags.NoTruncation));
}

function stringLiteralTypeValue(type: ts.Type): string | undefined {
  return (type.flags & ts.TypeFlags.StringLiteral) !== 0
    ? (type as ts.StringLiteralType).value
    : undefined;
}

async function effectFailureTags(
  type: ts.Type,
  location: ts.Node,
  ctx: AnalysisContext,
): Promise<{ tags: string[]; invalid: boolean }> {
  if ((type.flags & ts.TypeFlags.Never) !== 0) return { tags: [], invalid: false };
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return { tags: [], invalid: true };
  }
  if (type.isUnionType()) {
    return (await ts.asyncReduce<ts.Type, { tags: string[]; invalid: boolean }>((await type.getTypes()),
      async (result, part) => {
        const next = (await effectFailureTags(part, location, ctx));
        result.tags.push(...next.tags);
        result.invalid ||= next.invalid;
        return result;
      },
      { tags: [], invalid: false },
    ));
  }
  const apparent = (await ctx.checker.getApparentType(type));
  for (const propertyName of ["_tag", "tag"]) {
    const property = (await ctx.checker.getPropertyOfType(apparent, propertyName));
    if (!property) continue;
    const propertyType = (await ctx.checker.getTypeOfSymbolAtLocation(property, location));
    const tag = stringLiteralTypeValue(propertyType);
    if (tag) return { tags: [tag], invalid: false };
    if (propertyType.isUnionType()) {
      const unionMembers = (await propertyType.getTypes());
      const memberTags = unionMembers
        .map(stringLiteralTypeValue)
        .filter((v: string | undefined): v is string => v !== undefined);
      if (memberTags.length === unionMembers.length && memberTags.length > 0) {
        return { tags: memberTags, invalid: false };
      }
    }
  }
  return { tags: [], invalid: true };
}

async function effectEnvironmentNames(
  type: ts.Type,
  location: ts.Node,
  ctx: AnalysisContext,
): Promise<{ names: string[]; invalid: boolean }> {
  if ((type.flags & ts.TypeFlags.Never) !== 0) return { names: [], invalid: false };
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return { names: [], invalid: true };
  }
  if (type.isUnionType() || type.isIntersectionType()) {
    return (await ts.asyncReduce<ts.Type, { names: string[]; invalid: boolean }>((await type.getTypes()),
      async (result, part) => {
        const next = (await effectEnvironmentNames(part, location, ctx));
        result.names.push(...next.names);
        result.invalid ||= next.invalid;
        return result;
      },
      { names: [], invalid: false },
    ));
  }
  const literal = stringLiteralTypeValue(type);
  if (literal) return { names: [literal], invalid: false };
  const symbolName = (await type.getSymbol())?.name;
  if (symbolName && symbolName !== "__type" && symbolName !== "__object") {
    return { names: [symbolName], invalid: false };
  }
  const text = (await effectTypeName(type, location, ctx)).trim();
  if (text && text !== "object") return { names: [text], invalid: false };
  return { names: [], invalid: true };
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right, "en"));
}

function pushEffectDiagnostic(
  ctx: AnalysisContext,
  code: string,
  file: string,
  line: number,
  message: string,
  suggestion: string,
): void {
  const metadata = COMPILER_DIAGNOSTIC_CODES[code];
  ctx.diagnostics.push({
    severity: "error",
    code,
    ...(metadata ? { errorCode: metadata.code, docsUrl: metadata.docsUrl } : {}),
    file,
    line,
    message,
    suggestion,
  });
}

function scanEffectRuntimeEscapes(sourceFile: SourceFile, ctx: AnalysisContext): void {
  const relativeFile = sourcePath(ctx.rootDir, sourceFile.fileName);
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relativeFile)) return;
  const namespaceBindings = new Set<string>();
  const runtimeBindings = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const moduleName = statement.moduleSpecifier.text;
    if (moduleName !== "effect" && moduleName !== "effect/Effect" && moduleName !== "effect/Runtime") continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) namespaceBindings.add(clause.name.text);
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      namespaceBindings.add(clause.namedBindings.name.text);
    } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        const imported = element.propertyName?.text ?? element.name.text;
        if (moduleName === "effect" && (imported === "Effect" || imported === "Runtime")) {
          namespaceBindings.add(element.name.text);
        }
        if (["runPromise", "runPromiseExit", "runSync", "runFork"].includes(imported)) {
          runtimeBindings.add(element.name.text);
        }
      }
    }
  }
  if (namespaceBindings.size === 0 && runtimeBindings.size === 0) return;
  for (const call of descendantsOfKind<CallExpression>(sourceFile, ts.isCallExpression)) {
    let runtimeName: string | undefined;
    if (ts.isPropertyAccessExpression(call.expression)
      && namespaceBindings.has(call.expression.expression.getText(sourceFile))
      && ["runPromise", "runPromiseExit", "runSync", "runFork"].includes(call.expression.name.text)) {
      runtimeName = call.expression.name.text;
    } else if (ts.isIdentifier(call.expression) && runtimeBindings.has(call.expression.text)) {
      runtimeName = call.expression.text;
    }
    if (!runtimeName) continue;
    pushEffectDiagnostic(
      ctx,
      "effect-direct-runtime-execution",
      sourcePath(ctx.rootDir, sourceFile.fileName),
      lineOf(call),
      `Direct ${runtimeName} execution escapes the Effect boundary.`,
      "Return the Effect program to the Elysia boundary; only the framework adapter may interpret it.",
    );
  }
}

function isUnknownOrAny(type: ts.Type): boolean {
  return (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
}

async function inferDefaultControllerScope(
  deps: readonly string[],
  skipSelfDeps: readonly string[],
  hasOnDestroyFlag: boolean,
  moduleProviders: readonly ProviderNode[],
  ctx: AnalysisContext,
): Promise<Scope> {
  if (hasOnDestroyFlag || skipSelfDeps.length > 0) return "request";
  const resolveLocalAlias = (token: string): string => {
    let current = token;
    const seen = new Set<string>();
    while (!seen.has(current)) {
      seen.add(current);
      const alias = moduleProviders.find(
        (candidate) => candidate.token === current && candidate.kind === "existing" && !candidate.multi && candidate.useExisting,
      );
      if (!alias?.useExisting) break;
      current = alias.useExisting;
    }
    return current;
  };

  for (const rawDep of deps) {
    const dep = resolveLocalAlias(rawDep);
    const tokenInfo = ctx.tokensByName.get(dep);
    const singleTokenMap = tokenInfo?.stringName ? { [dep]: tokenInfo.stringName } : undefined;
    if (isRequestContextToken(dep, singleTokenMap) || isJobContextToken(dep, singleTokenMap)) {
      return "request";
    }
    if (tokenInfo?.scope === "request" || tokenInfo?.scope === "job") {
      return "request";
    }
    const localMatches = moduleProviders.filter((candidate) => candidate.token === dep);
    if (localMatches.length > 0) {
      if (localMatches.some((candidate) => candidate.scope !== "application")) {
        return "request";
      }
      continue;
    }
    const classInfo = ctx.classesByName.get(dep);
    if (classInfo) {
      const depInjectable = await parseInjectableOptions(classInfo.decl, ctx);
      if (depInjectable?.scope === "request" || depInjectable?.scope === "job") {
        return "request";
      }
    }
  }
  return "application";
}

async function parseController(
  input: Expression | ClassDeclaration,
  ctx: AnalysisContext,
  moduleProviders: readonly ProviderNode[] = [],
): Promise<ControllerNode | undefined> {
  let decl: ClassDeclaration | undefined;
  if (ts.isClassDeclaration(input)) {
    decl = input;
  } else {
    const unwrapped = unwrapForwardRef(input);
    const resolved = ts.isIdentifier(unwrapped) ? (await resolveDeclaration(unwrapped, ctx))[0] : undefined;
    if (resolved && ts.isClassDeclaration(resolved)) {
      decl = resolved;
    }
  }
  if (!decl) return undefined;
  const controllerDec = findDecorator(decl, "Controller");
  if (!controllerDec) return undefined;
  let path: string = "/";
  let standalone: boolean | undefined;
  const pathArg = decoratorArguments(controllerDec)[0];
  if (pathArg) {
    if (ts.isStringLiteral(pathArg)) {
      path = pathArg.text;
    } else if (ts.isObjectLiteralExpression(pathArg)) {
      const p = stringLiteralProp(pathArg, "path");
      if (p) path = p;
      standalone = booleanProp(pathArg, "standalone");
    }
  }

  const { deps, dependencyOptions, optionalDeps, selfDeps, skipSelfDeps, hostDeps, functionalInjects, missing } = await classDeps(decl, ctx);
  const file = sourcePath(ctx.rootDir, decl.getSourceFile().fileName);
  if (missing) {
    warn(ctx, "missing-deps", `controller ${decl.name?.text} 的部分构造依赖无法静态解析`, file, lineOf(decl));
  }

  const injectable = (await parseInjectableOptions(decl, ctx));
  const routes: RouteNode[] = [];
  const schemaImports: Record<string, string> = {};
  const classGuards: string[] = [];
  for (const dec of decoratorsOf(decl)) {
    if (decoratorName(dec) === "UseGuards") {
      for (const gArg of decoratorArguments(dec)) {
        classGuards.push((await tokenText(gArg, ctx)));
      }
    }
  }

  for (const method of decl.members.filter(ts.isMethodDeclaration)) {
    for (const dec of decoratorsOf(method)) {
      const name = decoratorName(dec);
      const httpMethod = name ? ROUTE_DECORATORS[name] : undefined;
      if (!httpMethod) continue;
      const args = decoratorArguments(dec);
      const pathArg = args[0];
      const routePath = pathArg && ts.isStringLiteral(pathArg) ? pathArg.text : "/";
      const route: RouteNode = {
        method: httpMethod,
        path: routePath,
        handler: propertyName(method.name),
      };
      const signature = (await ctx.checker.getSignatureFromDeclaration(method));
      const returnType = (await signature?.getReturnType());
      const resultType = returnType && (await ctx.checker.typeToString(returnType));
      if (resultType && /\bResponse\b/.test(resultType)) route.nativeResponse = true;
      const pathParams: string[] = [];
      const paramRegex = /:([a-zA-Z0-9_]+)/g;
      let match: RegExpExecArray | null;
      const fullPath = joinRoutePaths(path, routePath);
      while ((match = paramRegex.exec(fullPath)) !== null) {
        if (match[1] !== undefined) pathParams.push(match[1]);
      }
      if (joinRoutePaths(path, routePath).endsWith("/*")) pathParams.push("*");
      if (pathParams.length > 0) route.pathParams = pathParams;

      const paramBindings: string[] = [];
      const queryBindings: string[] = [];
      const paramTransforms: Record<string, "number" | "boolean" | "string"> = {};
      const paramDefaults: Record<string, unknown> = {};
      const queryTransforms: Record<string, "number" | "boolean" | "string"> = {};
      const queryDefaults: Record<string, unknown> = {};
      let hasBodyBinding: boolean = false;
      const handlerParams: HandlerParamNode[] = [];
      for (const p of method.parameters) {
        const pName = parameterName(p);
        let hasBindingDecorator: boolean = false;
        let paramNode: HandlerParamNode | undefined;
        for (const pDec of decoratorsOf(p)) {
          const dName = decoratorName(pDec);
          const dArgs = decoratorArguments(pDec);
          if (dName === "Param") {
            hasBindingDecorator = true;
            const parsed = parseBindingOptions(dArgs, pName);
            paramBindings.push(parsed.name);
            if (parsed.transform) paramTransforms[parsed.name] = parsed.transform;
            if (parsed.default !== undefined) paramDefaults[parsed.name] = parsed.default;
            paramNode = {
              name: pName,
              kind: "param",
              bindingName: parsed.name,
              ...(parsed.transform ? { transform: parsed.transform } : {}),
              default: parsed.default,
            };
          } else if (dName === "Query") {
            hasBindingDecorator = true;
            if (dArgs.length === 0) {
              paramNode = { name: pName, kind: "query" };
            } else {
              const parsed = parseBindingOptions(dArgs, pName);
              queryBindings.push(parsed.name);
              if (parsed.transform) queryTransforms[parsed.name] = parsed.transform;
              if (parsed.default !== undefined) queryDefaults[parsed.name] = parsed.default;
              paramNode = {
                name: pName,
                kind: "query",
                bindingName: parsed.name,
                ...(parsed.transform ? { transform: parsed.transform } : {}),
                default: parsed.default,
              };
            }
          } else if (dName === "Body") {
            hasBindingDecorator = true;
            hasBodyBinding = true;
            paramNode = { name: pName, kind: "body" };
          } else if (dName === "Headers") {
            hasBindingDecorator = true;
            const argument = dArgs[0];
            const bindingName = argument !== undefined && ts.isStringLiteral(argument) ? argument.text : undefined;
            paramNode = { name: pName, kind: "headers", ...(bindingName === undefined ? {} : { bindingName }) };
          } else if (dName === "Cookie") {
            hasBindingDecorator = true;
            const argument = dArgs[0];
            const bindingName = argument !== undefined && ts.isStringLiteral(argument) ? argument.text : undefined;
            paramNode = { name: pName, kind: "cookie", ...(bindingName === undefined ? {} : { bindingName }) };
          }
        }
        // Automatic route parameter binding (Angular withComponentInputBinding pattern):
        // If a method parameter name matches a route path parameter (:name) and has no explicit binding decorator,
        // automatically infer the path parameter binding and deduce its primitive transform.
        if (!hasBindingDecorator && pathParams.includes(pName)) {
          paramBindings.push(pName);
          const typeText = p.type ? nodeText(p.type) : "";
          let inferredTransform: "number" | "boolean" | "string" | undefined;
          if (typeText === "number") {
            paramTransforms[pName] = "number";
            inferredTransform = "number";
          } else if (typeText === "boolean") {
            paramTransforms[pName] = "boolean";
            inferredTransform = "boolean";
          }
          paramNode = {
            name: pName,
            kind: "param",
            bindingName: pName,
            ...(inferredTransform ? { transform: inferredTransform } : {}),
          };
        } else if (!hasBindingDecorator) {
          if (pName === "req" || pName === "ctx" || pName === "context") {
            paramNode = { name: pName, kind: "context" };
          } else {
            paramNode = { name: pName, kind: "unknown" };
          }
        }
        if (paramNode) handlerParams.push(paramNode);
      }
      if (paramBindings.length > 0) route.paramBindings = paramBindings;
      if (queryBindings.length > 0) route.queryBindings = queryBindings;
      if (Object.keys(paramTransforms).length > 0) route.paramTransforms = paramTransforms;
      if (Object.keys(paramDefaults).length > 0) route.paramDefaults = paramDefaults;
      if (Object.keys(queryTransforms).length > 0) route.queryTransforms = queryTransforms;
      if (Object.keys(queryDefaults).length > 0) route.queryDefaults = queryDefaults;
      if (hasBodyBinding) route.hasBodyBinding = true;
      if (handlerParams.length > 0) route.handlerParams = handlerParams;

      const routeGuards: string[] = [...classGuards];
      const routeCanDeactivate: string[] = [];
      for (const mDec of decoratorsOf(method)) {
        const dName = decoratorName(mDec);
        const mArgs = decoratorArguments(mDec);
        if (dName === "UseGuards") {
          for (const gArg of mArgs) {
            routeGuards.push((await tokenText(gArg, ctx)));
          }
        } else if (dName === "CanDeactivate") {
          for (const gArg of mArgs) {
            routeCanDeactivate.push((await tokenText(gArg, ctx)));
          }
        } else if (dName === "Title") {
          const tArg = mArgs[0];
          if (tArg && ts.isStringLiteral(tArg)) {
            route.title = tArg.text;
          }
        } else if (dName === "Data") {
          const dArg = mArgs[0];
          if (dArg && ts.isObjectLiteralExpression(dArg)) {
            route.data = { ...route.data, ...parseObjectLiteralValues(dArg) };
          }
        } else if (dName === "Resolve") {
          const rArg = mArgs[0];
          if (rArg && ts.isObjectLiteralExpression(rArg)) {
            const resolvers: Record<string, string> = route.resolvers ?? {};
            for (const prop of rArg.properties) {
              if (ts.isPropertyAssignment(prop)) {
                const rName = propertyName(prop.name);
                const init = prop.initializer;
                if (init) resolvers[rName] = (await tokenText(init, ctx));
              }
            }
            if (Object.keys(resolvers).length > 0) {
              route.resolvers = resolvers;
            }
          }
        }
      }

      const optionsArg = args[1];
      const optionsObject = (await resolveStaticObjectLiteral(optionsArg, ctx));
      if (optionsObject) {
        const permission = stringLiteralProp(optionsObject, "permission");
        if (permission !== undefined) route.permission = permission;
        const auth = stringLiteralProp(optionsObject, "auth");
        if (auth === "public" || auth === "authenticated" || auth === "permission") route.auth = auth;
        const parsePolicy = (await routePolicyProperty(optionsObject, "parse", ctx));
        const deletePolicy = (await routePolicyProperty(optionsObject, "allowDeleteBody", ctx));
        const idempotency = checkedRouteIdempotency(optionsObject, ctx, route.handler);
        if (idempotency !== undefined) route.idempotency = idempotency;
        const tagsPolicy = (await routePolicyProperty(optionsObject, "tags", ctx));
        const invalidateTagsPolicy = (await routePolicyProperty(optionsObject, "invalidateTags", ctx));
        if (parsePolicy.unresolved || deletePolicy.unresolved || tagsPolicy.unresolved || invalidateTagsPolicy.unresolved) {
          ctx.diagnostics.push({ severity: "error", code: "unresolved-route-body-policy", file,
            message: `Route ${route.handler} body policy must be statically resolvable; dynamic spreads, computed keys and shorthand policies are unsupported.` });
        }
        const tags = checkedRouteTags(tagsPolicy.value, ctx, route.handler, "tags");
        if (tags !== undefined) route.tags = tags;
        const invalidateTags = checkedRouteTags(invalidateTagsPolicy.value, ctx, route.handler, "invalidateTags");
        if (invalidateTags !== undefined) route.invalidateTags = invalidateTags;
        const parse = parsePolicy.value;
        if (parse) {
          if (ts.isStringLiteral(parse) && parse.text === "none") route.parse = "none";
          else ctx.diagnostics.push({ severity: "error", code: "invalid-route-parser", file,
            message: `Route ${route.handler} parse must be the literal "none".` });
        }
        const allowDeleteBody = deletePolicy.value;
        if (allowDeleteBody) {
          if (allowDeleteBody.kind === ts.SyntaxKind.TrueKeyword) route.allowDeleteBody = true;
          else ctx.diagnostics.push({ severity: "error", code: "invalid-delete-body-opt-in", file,
            message: `Route ${route.handler} allowDeleteBody must be the literal true.` });
        }
        const legacyResponseExpr = getProp(optionsObject, "response");
        const responsesExpr = getProp(optionsObject, "responses");
        const sseExpr = getProp(optionsObject, "sse");
        if (legacyResponseExpr !== undefined && responsesExpr !== undefined) {
          ctx.diagnostics.push({
            severity: "error",
            code: "conflicting-route-response-schema",
            errorCode: "SC3026",
            docsUrl: "https://supacloud.dev/errors/SC3026",
            file,
            line: lineOf(optionsObject),
            message: `Route ${route.handler} declares both response and responses; choose the status-map responses field.`,
            suggestion: "Remove response and represent the successful response as responses: { 200: Schema }.",
          });
        }
        if (sseExpr !== undefined && (legacyResponseExpr !== undefined || responsesExpr !== undefined)) {
          ctx.diagnostics.push({
            severity: "error",
            code: "conflicting-route-response-schema",
            errorCode: "SC3026",
            docsUrl: "https://supacloud.dev/errors/SC3026",
            file,
            line: lineOf(optionsObject),
            message: `Route ${route.handler} declares sse together with response or responses; SSE routes stream typed event chunks instead of a unary JSON payload.`,
            suggestion: "Keep only sse: EventChunkSchema for Server-Sent Events routes, or remove sse for unary HTTP responses.",
          });
        }
        const contract = getProp(optionsObject, "contract");
        if (contract && ts.isObjectLiteralExpression(contract)) {
          route.contract = {};
          for (const field of ["body", "response", "evidence"] as const) {
            const value = stringLiteralProp(contract, field);
            const allowed = field === "body" ? ["framework", "domain"]
              : field === "response" ? ["framework", "trusted-json", "native-json", "binary", "stream"] : undefined;
            if (getProp(contract, field) && (!value || (allowed && !allowed.includes(value)))) {
              ctx.diagnostics.push({ severity: "error", code: "invalid-route-contract", file,
                message: `Invalid contract.${field} on ${route.handler}; use an explicit supported string literal.` });
            } else if (value) Object.assign(route.contract, { [field]: value });
          }
        }
        const effectExpr = getProp(optionsObject, "effect");
        if (effectExpr) {
          if (effectExpr.kind === ts.SyntaxKind.FalseKeyword) {
            route.effectMode = "simple";
          } else {
          const effectObject = (await resolveStaticObjectLiteral(effectExpr, ctx));
          if (!effectObject) {
            ctx.diagnostics.push({
              severity: "error",
              code: "invalid-effect-contract",
              errorCode: "SC3030",
              docsUrl: "https://supacloud.dev/errors/SC3030",
              file,
              line: lineOf(effectExpr),
              message: `Route ${route.handler} effect must be a statically resolvable object literal.`,
              suggestion: 'Use effect: { required: true, errors: [...], dependencies: [...], retry: "none" }.',
            });
          } else {
            const effect: EffectRouteNode = { required: true };
            const requiredExpr = getProp(effectObject, "required");
            if (requiredExpr !== undefined && booleanProp(effectObject, "required") !== true) {
              ctx.diagnostics.push({
                severity: "error",
                code: "invalid-effect-contract",
                errorCode: "SC3030",
                docsUrl: "https://supacloud.dev/errors/SC3030",
                file,
                line: lineOf(requiredExpr),
                message: `Route ${route.handler} effect.required must be the literal true.`,
              });
            }
            const retry = stringLiteralProp(effectObject, "retry");
            if (retry !== undefined) {
              if (retry !== "none" && retry !== "explicit") {
                ctx.diagnostics.push({
                  severity: "error",
                  code: "invalid-effect-retry",
                  errorCode: "SC3031",
                  docsUrl: "https://supacloud.dev/errors/SC3031",
                  file,
                  line: lineOf(getProp(effectObject, "retry")!),
                  message: `Route ${route.handler} effect.retry must be "none" or "explicit".`,
                });
              } else {
                effect.retry = retry;
              }
            } else if (ctx.effectOptions.requireRetryPolicy === false) {
              effect.retry = "none";
            }
            const maxAttemptsExpr = getProp(effectObject, "maxAttempts");
            if (maxAttemptsExpr !== undefined) {
              const maxAttempts = numberLiteralProp(effectObject, "maxAttempts");
              if (maxAttempts === undefined || maxAttempts < 1 || !Number.isInteger(maxAttempts)) {
                ctx.diagnostics.push({
                  severity: "error",
                  code: "invalid-effect-retry",
                  errorCode: "SC3031",
                  docsUrl: "https://supacloud.dev/errors/SC3031",
                  file,
                  line: lineOf(maxAttemptsExpr),
                  message: `Route ${route.handler} effect.maxAttempts must be a positive integer.`,
                });
              } else {
                effect.maxAttempts = maxAttempts;
              }
            }
            if (effect.retry === "explicit" && effect.maxAttempts === undefined) {
              ctx.diagnostics.push({
                severity: "error",
                code: "invalid-effect-retry",
                errorCode: "SC3031",
                docsUrl: "https://supacloud.dev/errors/SC3031",
                file,
                line: lineOf(effectExpr),
                message: `Route ${route.handler} effect.maxAttempts is required when retry is "explicit".`,
              });
            }
            const timeoutExpr = getProp(effectObject, "timeoutMs");
            if (timeoutExpr !== undefined) {
              const timeoutMs = numberLiteralProp(effectObject, "timeoutMs");
              if (timeoutMs === undefined || timeoutMs <= 0 || !Number.isInteger(timeoutMs)) {
                ctx.diagnostics.push({
                  severity: "error",
                  code: "invalid-effect-timeout",
                  errorCode: "SC3032",
                  docsUrl: "https://supacloud.dev/errors/SC3032",
                  file,
                  line: lineOf(timeoutExpr),
                  message: `Route ${route.handler} effect.timeoutMs must be a positive integer.`,
                });
              } else {
                effect.timeoutMs = timeoutMs;
              }
            }
            const dependenciesExpr = getProp(effectObject, "dependencies");
            if (dependenciesExpr !== undefined) {
              const dependenciesArray = (await resolveStaticArrayLiteral(dependenciesExpr, ctx));
              if (!dependenciesArray
                || dependenciesArray.elements.some((element) => !ts.isStringLiteral(element) || element.text.trim().length === 0)) {
                ctx.diagnostics.push({
                  severity: "error",
                  code: "invalid-effect-dependencies",
                  errorCode: "SC3033",
                  docsUrl: "https://supacloud.dev/errors/SC3033",
                  file,
                  line: lineOf(dependenciesExpr),
                  message: `Route ${route.handler} effect.dependencies must be a string array or a const initialized with one.`,
                });
              } else {
                effect.dependencies = dependenciesArray.elements.map((element) => (element as ts.StringLiteral).text);
                if (new Set(effect.dependencies).size !== effect.dependencies.length) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "invalid-effect-dependencies",
                    errorCode: "SC3033",
                    docsUrl: "https://supacloud.dev/errors/SC3033",
                    file,
                    line: lineOf(dependenciesExpr),
                    message: `Route ${route.handler} effect.dependencies must not contain duplicate service names.`,
                    suggestion: "List each logical Effect dependency exactly once.",
                  });
                }
              }
            }
            const errorsExpr = getProp(effectObject, "errors");
            if (errorsExpr !== undefined) {
              const resolvedErrors = await resolveEffectErrorsExpression(errorsExpr, route.handler, file, ctx);
              if (resolvedErrors !== undefined) {
                effect.errors = resolvedErrors;
              }
            }
            route.effect = effect;
            const effectArguments = (await effectTypeArgumentsOf(returnType, ctx));
            const promiseReturn = Boolean(resultType && /\bPromise(?:<|\s)/.test(resultType));
            if (promiseReturn) {
              pushEffectDiagnostic(
                ctx,
                "effect-promise-return",
                file,
                lineOf(method),
                `Route ${route.handler} returns Promise instead of an Effect program.`,
                "Return Effect.Effect<Success, Failure, Requirements>; the Elysia boundary owns Promise interpretation.",
              );
            } else if (!effectArguments) {
              ctx.diagnostics.push({
                severity: "error",
                code: "effect-return-type",
                errorCode: "SC3035",
                docsUrl: "https://supacloud.dev/errors/SC3035",
                file,
                line: lineOf(method),
                message: `Route ${route.handler} declares an Effect contract but returns ${resultType ?? "an unresolved type"}.`,
                suggestion: "Return Effect.Effect<Success, Failure, Requirements> from the handler.",
              });
            }
            if (effectArguments) {
              const [, failureType, environmentType] = effectArguments;
              const failure = (await effectFailureTags(failureType, method, ctx));
              if (ctx.effectOptions.requireTaggedErrorTypes && failure.invalid) {
                pushEffectDiagnostic(
                  ctx,
                  "effect-error-type",
                  file,
                  lineOf(method),
                  `Route ${route.handler} must use never or a tagged failure union in Effect's error channel, not ${(await effectTypeName(failureType, method, ctx))}.`,
                  "Replace unknown/any with never or a union of objects carrying a literal _tag.",
                );
              } else if (ctx.effectOptions.requireTaggedErrorTypes && effect.errors !== undefined && !failure.invalid) {
                const declaredTags = sortedUnique(effect.errors.map((entry) => entry.tag));
                const typedTags = sortedUnique(failure.tags);
                if (declaredTags.join("\u0000") !== typedTags.join("\u0000")) {
                  pushEffectDiagnostic(
                    ctx,
                    "effect-error-mapping-type",
                    file,
                    lineOf(method),
                    `Route ${route.handler} maps [${declaredTags.join(", ")}], but its Effect failure type declares [${typedTags.join(", ")}].`,
                    "Make effect.errors and the Effect error type the same tagged union; do not hide unmapped failures.",
                  );
                }
              }

              const environment = (await effectEnvironmentNames(environmentType, method, ctx));
              if (ctx.effectOptions.requireExactDependencyTypes && effect.dependencies !== undefined) {
                if (environment.invalid) {
                  pushEffectDiagnostic(
                    ctx,
                    "effect-dependency-mismatch",
                    file,
                    lineOf(method),
                    `Route ${route.handler} uses an Effect environment that cannot be represented by its explicit dependency list.`,
                    "Use named service types or never in the third Effect type parameter.",
                  );
                } else {
                  const declaredDependencies = sortedUnique(effect.dependencies);
                  const typedDependencies = sortedUnique(environment.names);
                  if (declaredDependencies.join("\u0000") !== typedDependencies.join("\u0000")) {
                    pushEffectDiagnostic(
                      ctx,
                      "effect-dependency-mismatch",
                      file,
                      lineOf(method),
                      `Route ${route.handler} declares dependencies [${declaredDependencies.join(", ")}], but its Effect environment is [${typedDependencies.join(", ")}].`,
                      "Make effect.dependencies exactly match the third Effect type parameter.",
                    );
                  }
                }
              }
              if (ctx.effectOptions.requireTimeoutForDependencies
                && (effect.dependencies?.length ?? 0) > 0
                && effect.timeoutMs === undefined) {
                pushEffectDiagnostic(
                  ctx,
                  "effect-timeout-required",
                  file,
                  lineOf(method),
                  `Route ${route.handler} declares external Effect dependencies without a timeout.`,
                  "Add a positive effect.timeoutMs so external I/O cannot occupy a request indefinitely.",
                );
              }
            }
            if (ctx.effectOptions.forbidDirectThrows && method.body) {
              for (const throwStatement of descendantsOfKind(method.body, ts.isThrowStatement)) {
                pushEffectDiagnostic(
                  ctx,
                  "effect-direct-throw",
                  file,
                  lineOf(throwStatement),
                  `Route ${route.handler} throws directly instead of representing failure in Effect.`,
                  "Use Effect.fail with a tagged error value and map it in effect.errors.",
                );
              }
            }
          }
          }
        }
        for (const field of ["body", "params", "query", "headers", "cookie", "response", "sse"] as const) {
          const schemaExpr = getProp(optionsObject, field);
          if (schemaExpr && ts.isIdentifier(schemaExpr)) {
            route[field] = nodeText(schemaExpr);
            const importPath = (await importPathOf(schemaExpr, ctx));
            if (importPath) schemaImports[schemaExpr.text] = importPath;
            const declaration = (await resolveDeclaration(schemaExpr, ctx))[0];
            const opaque = (await isOpaqueSchema(schemaExpr, declaration, ctx));
            (route.schemaKinds ??= {})[field] = opaque ? "opaque" : "declared";
            if (opaque) {
              ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, schemaExpr.text), "opaque");
            } else {
              await recordStaticRouteSchema(importPath, schemaExpr.text, declaration, ctx);
            }
          }
        }
        const responsesObject = (await resolveStaticObjectLiteral(responsesExpr, ctx));
        if (responsesObject) {
          const responses: Record<string, string> = {};
          const selectors = new Map<string, string>();
          for (const property of responsesObject.properties) {
            if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) continue;
            const status = propertyName(property.name);
            if (!isRouteResponseSelector(status)) {
              ctx.diagnostics.push({
                severity: "error",
                code: "invalid-route-response-selector",
                errorCode: "SC3025",
                docsUrl: "https://supacloud.dev/errors/SC3025",
                file,
                line: lineOf(property.name),
                message: `Route ${route.handler} uses unsupported response selector "${status}". Use an HTTP status (100-599), a status family such as 4XX/5XX, or default.`,
              });
              continue;
            }
            const canonical = canonicalRouteResponseSelector(status);
            const existingSelector = selectors.get(canonical);
            if (existingSelector !== undefined) {
              ctx.diagnostics.push({
                severity: "error",
                code: "duplicate-route-response-selector",
                errorCode: "SC3027",
                docsUrl: "https://supacloud.dev/errors/SC3027",
                file,
                line: lineOf(property.name),
                message: `Route ${route.handler} declares duplicate response selectors "${existingSelector}" and "${status}".`,
                suggestion: `Keep one ${canonical} selector so runtime, clients and OpenAPI choose the same schema.`,
              });
              continue;
            }
            selectors.set(canonical, status);
            const schemaExpr = property.initializer;
            if (!ts.isIdentifier(schemaExpr)) {
              ctx.diagnostics.push({
                severity: "error",
                code: "invalid-route-response-map",
                file,
                message: `Route ${route.handler} response schemas must be exported identifier references.`,
              });
              continue;
            }
            responses[canonical] = schemaExpr.text;
            const importPath = (await importPathOf(schemaExpr, ctx));
            if (importPath) schemaImports[schemaExpr.text] = importPath;
            const declaration = (await resolveDeclaration(schemaExpr, ctx))[0];
            const opaque = (await isOpaqueSchema(schemaExpr, declaration, ctx));
            const previousKind = route.schemaKinds?.response;
            (route.schemaKinds ??= {}).response = opaque || previousKind === "opaque" ? "opaque" : "declared";
            if (opaque) {
              ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, schemaExpr.text), "opaque");
            } else {
              await recordStaticRouteSchema(importPath, schemaExpr.text, declaration, ctx);
            }
          }
          if (Object.keys(responses).length > 0) route.responses = responses;
        }
        const commandExpr = getProp(optionsObject, "command");
        if (commandExpr && ts.isIdentifier(commandExpr)) {
          const commandDecl = (await resolveDeclaration(commandExpr, ctx))[0];
          route.command = commandDecl && ts.isClassDeclaration(commandDecl)
            ? (commandDecl.name?.text ?? commandExpr.text)
            : commandExpr.text;
        }
        const guardsExpr = getProp(optionsObject, "guards");
        if (guardsExpr && ts.isArrayLiteralExpression(guardsExpr)) {
          for (const el of guardsExpr.elements) {
            routeGuards.push((await tokenText(el, ctx)));
          }
        }
        const canMatchExpr = getProp(optionsObject, "canMatch");
        if (canMatchExpr && ts.isArrayLiteralExpression(canMatchExpr)) {
          const canMatchList: string[] = [];
          for (const el of canMatchExpr.elements) {
            canMatchList.push((await tokenText(el, ctx)));
          }
          if (canMatchList.length > 0) {
            route.canMatch = canMatchList;
          }
        }
        const canDeactivateExpr = getProp(optionsObject, "canDeactivate");
        if (canDeactivateExpr && ts.isArrayLiteralExpression(canDeactivateExpr)) {
          for (const el of canDeactivateExpr.elements) {
            routeCanDeactivate.push((await tokenText(el, ctx)));
          }
        }
        const resolversExpr = getProp(optionsObject, "resolvers");
        if (resolversExpr && ts.isObjectLiteralExpression(resolversExpr)) {
          const resolvers: Record<string, string> = {};
          for (const prop of resolversExpr.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const rName = propertyName(prop.name);
              const init = prop.initializer;
              if (init) resolvers[rName] = (await tokenText(init, ctx));
            }
          }
          if (Object.keys(resolvers).length > 0) {
            route.resolvers = resolvers;
          }
        }
        const redirectToExpr = getProp(optionsObject, "redirectTo");
        if (redirectToExpr && ts.isStringLiteral(redirectToExpr)) {
          route.redirectTo = redirectToExpr.text;
        }
        const pathMatchExpr = getProp(optionsObject, "pathMatch");
        if (pathMatchExpr && ts.isStringLiteral(pathMatchExpr)) {
          const val = pathMatchExpr.text;
          if (val === "full" || val === "prefix") {
            route.pathMatch = val;
          }
        }
        const titleExpr = getProp(optionsObject, "title");
        if (titleExpr && ts.isStringLiteral(titleExpr)) {
          route.title = titleExpr.text;
        }
        const dataExpr = getProp(optionsObject, "data");
        if (dataExpr && ts.isObjectLiteralExpression(dataExpr)) {
          route.data = { ...route.data, ...parseObjectLiteralValues(dataExpr) };
        }
        const aspects = (await parseAspectRefs(
          getProp(optionsObject, "aspects"),
          ctx,
          `route ${httpMethod} ${routePath}`,
        ));
        if (aspects.length > 0) route.aspects = aspects;
        const skipAspects = parseSkipAspects(
          getProp(optionsObject, "skipAspects"),
          ctx,
          `route ${httpMethod} ${routePath}`,
        );
        if (skipAspects.length > 0) route.skipAspects = skipAspects;
      }
      if (routeGuards.length > 0) {
        route.guards = routeGuards;
      }
      if (routeCanDeactivate.length > 0) {
        route.canDeactivate = routeCanDeactivate;
      }
      routes.push(route);
    }
  }

  const hasOnDestroyFlag = hasDestroyHook(decl);
  const effectiveScope: Scope = injectable?.scope
    ?? await inferDefaultControllerScope(deps, skipSelfDeps, hasOnDestroyFlag, moduleProviders, ctx);

  return {
    className: decl.name?.text ?? "<anonymous>",
    path,
    scope: effectiveScope,
    deps,
    ...(hasOnDestroyFlag ? { hasOnDestroy: true } : {}),
    ...(hasInitHook(decl) ? { hasOnInit: true } : {}),
    ...(dependencyOptions.length > 0 ? { dependencyOptions } : {}),
    ...(optionalDeps.length > 0 ? { optionalDeps } : {}),
    ...(selfDeps.length > 0 ? { selfDeps } : {}),
    ...(skipSelfDeps.length > 0 ? { skipSelfDeps } : {}),
    ...(hostDeps.length > 0 ? { hostDeps } : {}),
    ...(functionalInjects.length > 0 ? { functionalInjects } : {}),
    ...(standalone ? { standalone: true } : {}),
    routes,
    file,
    importPath: modulePath(ctx.rootDir, decl.getSourceFile().fileName),
    ...(Object.keys(schemaImports).length > 0 ? { schemaImports } : {}),
  };
}

async function parseJobOptions(
  meta: ObjectLiteralExpression,
  owner: string,
  ctx: AnalysisContext,
): Promise<Partial<Pick<JobNode, "input" | "output" | "schemaKinds" | "schemaImports" | "mode" | "timeoutSec" | "maxAttempts" | "idempotency">>> {
  const result: Partial<Pick<JobNode, "input" | "output" | "schemaKinds" | "schemaImports" | "mode" | "timeoutSec" | "maxAttempts" | "idempotency">> = {};
  const mode = parseJobEnum(meta, "mode", JOB_MODES, owner, ctx, "invalid-job-mode", "SC4018");
  const effectiveMode = mode ?? "task";
  if (mode !== undefined) result.mode = mode;

  const timeoutSec = parseJobInteger(
    meta,
    "timeoutSec",
    1,
    JOB_TIMEOUT_MAX_SEC,
    owner,
    ctx,
    "invalid-job-timeout",
    "SC4015",
  );
  if (timeoutSec !== undefined) result.timeoutSec = timeoutSec;

  const maxAttempts = parseJobInteger(
    meta,
    "maxAttempts",
    1,
    effectiveMode === "workflow" ? JOB_WORKFLOW_MAX_ATTEMPTS : JOB_TASK_MAX_ATTEMPTS,
    owner,
    ctx,
    "invalid-job-attempts",
    "SC4016",
  );
  if (maxAttempts !== undefined) result.maxAttempts = maxAttempts;

  const idempotency = parseJobEnum(
    meta,
    "idempotency",
    JOB_IDEMPOTENCY,
    owner,
    ctx,
    "invalid-job-idempotency",
    "SC4017",
  );
  if (idempotency !== undefined) result.idempotency = idempotency;

  const schemaImports: Record<string, string> = {};
  const schemaKinds: Partial<Record<"input" | "output", JobSchemaKind>> = {};
  for (const field of ["input", "output"] as const) {
    const expression = getProp(meta, field);
    if (!expression) continue;
    if (!ts.isIdentifier(expression)) {
      jobOptionError(
        ctx,
        "invalid-job-schema",
        `${owner} 的 ${field} schema 必须是可静态解析的标识符引用，不能使用内联调用或动态表达式`,
        expression,
        "SC4019",
        `将 schema 提取为命名导出，例如 ${field}: ${field === "input" ? "JobInput" : "JobOutput"}。`,
      );
      continue;
    }
    const declaration = (await resolveDeclaration(expression, ctx))[0];
    const importPath = (await importPathOf(expression, ctx));
    if (!declaration || !importPath) {
      jobOptionError(
        ctx,
        "invalid-job-schema",
        `${owner} 的 ${field} schema '${expression.text}' 无法解析为项目内静态引用`,
        expression,
        "SC4019",
        "确保 schema 是当前项目中可导入的命名变量。",
      );
      continue;
    }
    result[field] = expression.text;
    schemaImports[expression.text] = importPath;
    const kind = (await jobSchemaKind(expression, declaration, ctx));
    schemaKinds[field] = kind;
    if (kind === "opaque") {
      ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, expression.text), "opaque");
    } else {
      await recordStaticRouteSchema(importPath, expression.text, declaration, ctx);
    }
  }
  if (Object.keys(schemaImports).length > 0) result.schemaImports = schemaImports;
  if (Object.keys(schemaKinds).length > 0) result.schemaKinds = schemaKinds;
  return result;
}

function parseJobEnum<T extends string>(
  meta: ObjectLiteralExpression,
  field: string,
  allowed: readonly T[],
  owner: string,
  ctx: AnalysisContext,
  code: string,
  errorCode: string,
): T | undefined {
  const expression = getProp(meta, field);
  if (!expression) return undefined;
  if (!ts.isStringLiteral(expression) || !allowed.includes(expression.text as T)) {
    jobOptionError(
      ctx,
      code,
      `${owner} 的 ${field} 必须是 ${allowed.map((value) => JSON.stringify(value)).join(" 或 ")} 字符串字面量`,
      expression,
      errorCode,
    );
    return undefined;
  }
  return expression.text as T;
}

function parseJobInteger(
  meta: ObjectLiteralExpression,
  field: string,
  min: number,
  max: number,
  owner: string,
  ctx: AnalysisContext,
  code: string,
  errorCode: string,
): number | undefined {
  const expression = getProp(meta, field);
  if (!expression) return undefined;
  const value = ts.isNumericLiteral(expression) ? Number(expression.text) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    jobOptionError(
      ctx,
      code,
      `${owner} 的 ${field} 必须是 ${min} 到 ${max} 之间的安全整数`,
      expression,
      errorCode,
    );
    return undefined;
  }
  return value;
}

function jobOptionError(
  ctx: AnalysisContext,
  code: string,
  message: string,
  node: ts.Node,
  errorCode: string,
  suggestion?: string,
): void {
  ctx.diagnostics.push({
    severity: "error",
    code,
    message,
    file: sourcePath(ctx.rootDir, node.getSourceFile().fileName),
    line: lineOf(node),
    ...(suggestion === undefined ? {} : { suggestion }),
    errorCode,
    docsUrl: `https://supacloud.dev/errors/${errorCode}`,
  });
}

async function jobSchemaKind(
  identifier: Identifier,
  declaration: ts.Declaration,
  ctx: AnalysisContext,
): Promise<JobSchemaKind> {
  return (await isOpaqueSchema(identifier, declaration, ctx)) ? "opaque" : "declared";
}

async function recordStaticRouteSchema(
  importPath: string | undefined,
  symbol: string,
  declaration: ts.Declaration | undefined,
  ctx: AnalysisContext,
): Promise<void> {
  const key = routeSchemaGraphKey(importPath, symbol);
  if (ctx.routeSchemaAttempted.has(key)) return;
  ctx.routeSchemaAttempted.add(key);
  if (!declaration) {
    ctx.routeSchemaSkips.set(key, "unresolved-reference");
    return;
  }
  const extracted = await extractStaticSchemaFromDeclaration(
    declaration,
    async (identifier) => (await resolveDeclaration(identifier, ctx))[0],
  );
  if (extracted.kind === "resolved") {
    ctx.routeSchemas.set(key, extracted.schema as Record<string, unknown>);
  } else {
    ctx.routeSchemaSkips.set(key, extracted.reason);
  }
}

function collectModuleSchemaKeys(module: ModuleNode): string[] {
  const keys: string[] = [];
  for (const controller of module.controllers) {
    for (const route of controller.routes) {
      for (const field of ["body", "params", "query", "headers", "cookie", "response", "sse"] as const) {
        const symbol = route[field];
        if (!symbol) continue;
        keys.push(routeSchemaGraphKey(controller.schemaImports?.[symbol], symbol));
      }
      for (const symbol of Object.values(route.responses ?? {})) {
        keys.push(routeSchemaGraphKey(controller.schemaImports?.[symbol], symbol));
      }
    }
  }
  for (const job of module.jobs ?? []) {
    for (const field of ["input", "output"] as const) {
      const symbol = job[field];
      if (!symbol) continue;
      keys.push(routeSchemaGraphKey(job.schemaImports?.[symbol], symbol));
    }
  }
  return keys;
}

function collectModuleRouteSchemas(
  module: ModuleNode,
  allRouteSchemas: ReadonlyMap<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const owned: Record<string, Record<string, unknown>> = {};
  for (const key of collectModuleSchemaKeys(module)) {
    const schema = allRouteSchemas.get(key);
    if (schema) owned[key] = schema;
  }
  return owned;
}

function collectModuleRouteSchemaSkips(
  module: ModuleNode,
  allSkips: ReadonlyMap<string, string>,
): Record<string, string> {
  const owned: Record<string, string> = {};
  for (const key of collectModuleSchemaKeys(module)) {
    const skip = allSkips.get(key);
    if (skip) owned[key] = skip;
  }
  return owned;
}

/** 判断边界自身是否接受任意值，不把嵌套扩展字段误当作整个边界无校验。 */
async function isOpaqueSchema(
  identifier: Identifier,
  declaration: ts.Declaration | undefined,
  ctx: AnalysisContext,
): Promise<boolean> {
  async function opaque(type: ts.Type, seen: Set<ts.Type>): Promise<boolean> {
    if (seen.has(type)) return false;
    const nextSeen = new Set(seen).add(type);
    const kindProperty = (await type.getProperty("~kind"));
    const kind = kindProperty && (await ctx.checker.getTypeOfSymbolAtLocation(kindProperty, identifier));
    if (kind?.isStringLiteralType()) {
      if (kind.value === "Unknown" || kind.value === "Any") return true;
      if (kind.value === "Union" || kind.value === "Intersect") {
        const property = (await type.getProperty(kind.value === "Union" ? "anyOf" : "allOf"));
        if (!property) return true;
        const members = (await ctx.checker.getIndexTypeOfType(
          (await ctx.checker.getTypeOfSymbolAtLocation(property, identifier)), ts.IndexKind.Number,
        ));
        if (!members) return true;
        const branches = members.isUnionType() ? (await members.getTypes()) : [members];
        return kind.value === "Union"
          ? (await ts.asyncSome(branches, async (branch) => (await opaque(branch, nextSeen))))
          : (await ts.asyncEvery(branches, async (branch) => (await opaque(branch, nextSeen))));
      }
      return false;
    }
    return /^T(?:Unknown|Any)\b/.test((await ctx.checker.typeToString(type)));
  }
  if ((await opaque((await ctx.checker.getTypeAtLocation(identifier)), new Set()))) return true;
  const initializer = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  return Boolean(initializer && ts.isCallExpression(initializer) && ts.isPropertyAccessExpression(initializer.expression)
    && ["Unknown", "Any"].includes(initializer.expression.name.text));
}

function checkedRpc(meta: ObjectLiteralExpression, ctx: AnalysisContext): string | undefined {
  const expression = getProp(meta, "rpc");
  if (!expression) return undefined;
  const value = stringLiteralProp(meta, "rpc");
  if (value?.trim()) return value;
  ctx.diagnostics.push({ severity: "error", code: "invalid-command-rpc",
    file: sourcePath(ctx.rootDir, meta.getSourceFile().fileName), line: lineOf(meta),
    message: "Command rpc must be a non-empty string literal identifying a configured adapter.",
    suggestion: "Declare a named RPC adapter and its tested persistence capabilities." });
  return undefined;
}

function checkedBranches(meta: ObjectLiteralExpression, ctx: AnalysisContext): CommandBranchNode[] | undefined {
  const expression = getProp(meta, "branches");
  if (!expression) return undefined;
  if (!ts.isArrayLiteralExpression(expression)) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-command-branches",
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
      message: "Command branches must be an explicit object array.",
      suggestion: "Declare each branch as { when, rpc, transaction, audit, idempotency, boundary }.",
    });
    return undefined;
  }
  const branches: CommandBranchNode[] = [];
  for (const item of expression.elements) {
    if (!ts.isObjectLiteralExpression(item)) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-command-branches",
        file: sourcePath(ctx.rootDir, item.getSourceFile().fileName),
        line: lineOf(item),
        message: "Command branches entries must be object literals.",
      });
      continue;
    }
    const when = stringLiteralProp(item, "when");
    const rpc = stringLiteralProp(item, "rpc");
    const transaction = checkedCommandMode(item, "transaction", ctx, "command branch") ?? "none";
    const audit = stringLiteralProp(item, "audit");
    const idempotency = checkedCommandMode(item, "idempotency", ctx, "command branch") ?? "none";
    const boundary = stringLiteralProp(item, "boundary");
    const validBoundary = boundary === undefined || boundary === "database" || boundary === "external";
    const validWhen = when !== undefined && /^(?:[A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*\s*===\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.test(when);
    if (!when || !validWhen || !rpc?.trim() || !validBoundary) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-command-branches",
        file: sourcePath(ctx.rootDir, item.getSourceFile().fileName),
        line: lineOf(item),
        message: "Command branches require a restricted equality selector, a non-empty rpc, and a valid boundary.",
        suggestion: "Use when: 'resource === \"value\"' (or body.resource/params.resource/query.resource), plus a named RPC adapter.",
      });
      continue;
    }
    branches.push({
      when,
      rpc,
      transaction,
      ...(audit === undefined ? {} : { audit }),
      idempotency,
      ...(boundary === undefined ? {} : { boundary }),
    });
  }
  if (branches.length === 0) return [];
  if (new Set(branches.map((branch) => branch.when)).size !== branches.length) {
    ctx.diagnostics.push({
      severity: "error",
      code: "duplicate-command-branch",
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
      message: "Command branches must use distinct selectors.",
      suggestion: "Make each branch selector mutually distinct.",
    });
  }
  return branches;
}

function checkedBranchesFallback(meta: ObjectLiteralExpression, ctx: AnalysisContext): "reject" | "command" | undefined {
  const expression = getProp(meta, "branchesFallback");
  if (!expression) return undefined;
  const value = stringLiteralProp(meta, "branchesFallback");
  if (value === "reject" || value === "command") return value;
  ctx.diagnostics.push({
    severity: "error",
    code: "invalid-command-branches-fallback",
    file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
    line: lineOf(expression),
    message: "Command branchesFallback must be 'reject' or 'command'.",
    suggestion: "Use branchesFallback: 'command' only when the command handler owns the unmatched-input boundary.",
  });
  return undefined;
}

/**
 * Dependency resolution for class provider / controller:
 * @Injectable({ deps }) > constructor @Inject parameter decorator > constructor parameter type name
 * (only when type name is a known class / known token); otherwise marked missing.
 */
async function classDeps(
  cls: ClassDeclaration,
  ctx: AnalysisContext,
): Promise<{
  deps: string[];
  dependencyOptions: DependencyOptions[];
  optionalDeps: string[];
  selfDeps: string[];
  skipSelfDeps: string[];
  hostDeps: string[];
  functionalInjects: FunctionalInjectNode[];
  missing: boolean;
}> {
  const injectable = (await parseInjectableOptions(cls, ctx));
  const ctor = cls.members.find(ts.isConstructorDeclaration);
  const deps: string[] = injectable?.deps ? [...injectable.deps] : [];
  const dependencyOptions: DependencyOptions[] = deps.map(() => ({}));
  const optionalDeps: string[] = [];
  const selfDeps: string[] = [];
  const skipSelfDeps: string[] = [];
  const hostDeps: string[] = [];
  const functionalInjects: FunctionalInjectNode[] = [];
  let missing: boolean = false;

  if (!injectable?.deps && ctor && ctor.parameters.length > 0) {
    const injectParams = (await parseInjectParams(cls, ctx));
    const optionalIndices = parseOptionalParams(cls);
    const selfIndices = parseModifierParams(cls, "Self");
    const skipSelfIndices = parseModifierParams(cls, "SkipSelf");
    const hostIndices = parseModifierParams(cls, "Host");
    ctor.parameters.forEach((param, index) => {
      const isOptional = optionalIndices.has(index);
      const injected = injectParams.get(index);
      const tokenName = injected ?? paramTypeTokenName(param, ctx);
      if (tokenName) {
        deps.push(tokenName);
        dependencyOptions.push({ optional: isOptional, self: selfIndices.has(index), skipSelf: skipSelfIndices.has(index), host: hostIndices.has(index) });
        if (isOptional) optionalDeps.push(tokenName);
        if (selfIndices.has(index)) selfDeps.push(tokenName);
        if (skipSelfIndices.has(index)) skipSelfDeps.push(tokenName);
        if (hostIndices.has(index)) hostDeps.push(tokenName);
      } else {
        // Optional changes absence handling, not the requirement for a static token.
        missing = true;
      }
    });
  }

  // Property-level inject() calls (Angular functional DI syntax: private foo = inject(TOKEN)).
  for (const prop of cls.members.filter(ts.isPropertyDeclaration)) {
    const init = prop.initializer;
    if (init && ts.isCallExpression(init)) {
      const callName = nodeText(init.expression).split(".").pop();
      if (callName === "inject") {
        const [tokenArg, optionsArg] = init.arguments;
        if (tokenArg) {
          const tokenName = (await tokenText(tokenArg, ctx));
          const unwrappedToken = unwrapForwardRef(tokenArg);
          const known = ts.isStringLiteral(unwrappedToken)
            || (ts.isIdentifier(unwrappedToken)
              && (ctx.tokensByName.has(tokenName) || ctx.classesByName.has(tokenName)));
          if (!known) {
            missing = true;
            continue;
          }
          if (!deps.includes(tokenName)) deps.push(tokenName);
          const options = optionsArg && ts.isObjectLiteralExpression(optionsArg)
            ? {
                optional: booleanProp(optionsArg, "optional") ?? false,
                self: booleanProp(optionsArg, "self") ?? false,
                skipSelf: booleanProp(optionsArg, "skipSelf") ?? false,
                host: booleanProp(optionsArg, "host") ?? false,
              }
            : { optional: false, self: false, skipSelf: false, host: false };
          if (options.optional && !optionalDeps.includes(tokenName)) optionalDeps.push(tokenName);
          if (options.self && !selfDeps.includes(tokenName)) selfDeps.push(tokenName);
          if (options.skipSelf && !skipSelfDeps.includes(tokenName)) skipSelfDeps.push(tokenName);
          if (options.host && !hostDeps.includes(tokenName)) hostDeps.push(tokenName);
          if (!functionalInjects.some((entry) => entry.token === tokenName)) {
            const declaration = ts.isIdentifier(unwrappedToken) ? (await resolveDeclaration(unwrappedToken, ctx))[0] : undefined;
            const localFile = declaration && isProjectSourcePath(declaration.getSourceFile().fileName, ctx.rootDir)
              ? declaration.getSourceFile().fileName : undefined;
            const importModule = declaration && !localFile && ts.isIdentifier(unwrappedToken)
              ? (await importModuleOf(unwrappedToken, ctx)) : undefined;
            functionalInjects.push({
              token: tokenName,
              expression: nodeText(unwrappedToken),
              ...(localFile ? { importPath: modulePath(ctx.rootDir, localFile) } : {}),
              ...(importModule === undefined ? {} : { importModule }),
              ...options,
            });
          }
        }
      }
    }
  }

  return { deps, dependencyOptions, optionalDeps, selfDeps, skipSelfDeps, hostDeps, functionalInjects, missing };
}

/** Fallback for constructor parameter type name: only used if type name references a known class or known InjectionToken variable. */
function paramTypeTokenName(param: ParameterDeclaration, ctx: AnalysisContext): string | undefined {
  const typeNode = param.type;
  if (!typeNode) return undefined;
  const text = nodeText(typeNode).replace(/<.*>$/, "").replace(/\[\]$/, "").trim();
  if (ctx.classesByName.has(text)) return text;
  if (ctx.tokensByName.has(text)) return text;
  return undefined;
}

// ---------------------------------------------------------------------------
// AST Utilities
// ---------------------------------------------------------------------------

async function parseInjectableOptions(
  cls: ClassDeclaration,
  ctx?: AnalysisContext,
): Promise<{ scope?: Scope; providedIn?: "root"; deps?: string[] } | undefined> {
  const dec = findDecorator(cls, "Injectable");
  if (!dec) return undefined;
  const obj = decoratorObjectArg(dec);
  if (!obj) return {};
  const scope = stringLiteralProp(obj, "scope");
  const providedIn = stringLiteralProp(obj, "providedIn");
  const depsExpr = getProp(obj, "deps");
  return {
    ...(scope && isScope(scope) ? { scope } : {}),
    ...(providedIn === "root" ? { providedIn } : {}),
    ...(depsExpr ? { deps: (await ts.asyncMap(arrayProp(obj, "deps"), async (el) => (ctx ? (await tokenNameOf(el, ctx)).name : nodeText(el)))) } : {}),
  };
}

/** Constructor @Inject(token) parameter decorator -> parameter index -> token name. */
async function parseInjectParams(cls: ClassDeclaration, ctx: AnalysisContext): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  const ctor = cls.members.find(ts.isConstructorDeclaration);
  if (!ctor) return result;
  (await ts.asyncForEach(ctor.parameters, async (param, index) => {
    for (const dec of decoratorsOf(param)) {
      if (decoratorName(dec) !== "Inject") continue;
      const arg = decoratorArguments(dec)[0];
      if (arg) result.set(index, (await tokenText(arg, ctx)));
    }
  }));
  return result;
}

/** Constructor @Optional() parameter decorator or question token -> parameter indices. */
function parseOptionalParams(cls: ClassDeclaration): Set<number> {
  const result = new Set<number>();
  const ctor = cls.members.find(ts.isConstructorDeclaration);
  if (!ctor) return result;
  ctor.parameters.forEach((param, index) => {
    for (const dec of decoratorsOf(param)) {
      if (decoratorName(dec) === "Optional") result.add(index);
    }
    if (param.questionToken) result.add(index);
  });
  return result;
}

function parseModifierParams(cls: ClassDeclaration, modifierName: string): Set<number> {
  const result = new Set<number>();
  const ctor = cls.members.find(ts.isConstructorDeclaration);
  if (!ctor) return result;
  ctor.parameters.forEach((param, index) => {
    for (const dec of decoratorsOf(param)) {
      if (decoratorName(dec) === modifierName) result.add(index);
    }
  });
  return result;
}

function unwrapForwardRef(expr: Expression): Expression {
  if (ts.isCallExpression(expr)) {
    const exprText = nodeText(expr.expression);
    if (exprText === "forwardRef" || exprText.endsWith(".forwardRef")) {
      const arg = expr.arguments[0];
      if (arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))) {
        const body = arg.body;
        if (body && ts.isExpression(body)) {
          return unwrapForwardRef(body);
        }
      }
    }
  }
  return expr;
}

async function tokenText(expr: Expression, ctx: AnalysisContext): Promise<string> {
  const unwrapped = unwrapForwardRef(expr);
  if (ts.isStringLiteral(unwrapped)) return unwrapped.text;
  if (ts.isIdentifier(unwrapped)) {
    const decl = (await resolveDeclaration(unwrapped, ctx))[0];
    if (decl && ts.isClassDeclaration(decl)) return decl.name?.text ?? unwrapped.text;
    if (decl && ts.isVariableDeclaration(decl)) return variableName(decl);
  }
  return nodeText(unwrapped);
}

async function resolveScope(
  input: { explicit?: Scope; cls?: ClassDeclaration; tokenName: string },
  ctx: AnalysisContext,
): Promise<Scope> {
  if (input.explicit) return input.explicit;
  if (input.cls) {
    const injectable = (await parseInjectableOptions(input.cls, ctx));
    if (injectable?.scope) return injectable.scope;
  }
  const token = ctx.tokensByName.get(input.tokenName);
  if (token?.scope) return token.scope;
  return "application";
}

/** Identifier -> token name + kind (resolves across imports to declaration). */
async function tokenNameOf(expr: Expression, ctx: AnalysisContext): Promise<{ name: string; kind: TokenKind }> {
  const unwrapped = unwrapForwardRef(expr);
  if (ts.isIdentifier(unwrapped)) {
    const decl = (await resolveDeclaration(unwrapped, ctx))[0];
    if (decl && ts.isClassDeclaration(decl)) {
      return { name: decl.name?.text ?? nodeText(expr), kind: "class" };
    }
    if (decl && ts.isVariableDeclaration(decl)) {
      const name = variableName(decl);
      return { name, kind: ctx.tokensByName.has(name) ? "injection-token" : "class" };
    }
    if (ctx.tokensByName.has(unwrapped.text)) {
      return { name: unwrapped.text, kind: "injection-token" };
    }
  }
  return { name: nodeText(expr), kind: "class" };
}

/** Resolves identifier to its declarations (following import and barrel re-export aliases). */
async function resolveDeclaration(id: Identifier, ctx: AnalysisContext): Promise<ts.Declaration[]> {
  let symbol = id.parent && ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
    ? (await ctx.checker.getShorthandAssignmentValueSymbol(id.parent))
    : (await ctx.checker.getSymbolAtLocation(id));
  if (!symbol) return [];
  let declarations = (await ts.declarationsOf(symbol));
  for (let guard: number = 0; guard < 8; guard += 1) {
    const isAlias = (symbol.flags & ts.SymbolFlags.Alias) !== 0 || declarations.some(
      (d) =>
        ts.isImportSpecifier(d)
        || ts.isImportClause(d)
        || ts.isNamespaceImport(d)
        || ts.isExportSpecifier(d),
    );
    if (!isAlias) break;
    if (!(symbol.flags & ts.SymbolFlags.Alias)) break;
    const aliased = (await ctx.checker.getAliasedSymbol(symbol));
    if (aliased === symbol) break;
    symbol = aliased;
    declarations = (await ts.declarationsOf(aliased));
  }
  return declarations;
}

/** File path where identifier is defined (relative to rootDir, stripped of extension) for import generation. */
async function importPathOf(id: Identifier, ctx: AnalysisContext): Promise<string | undefined> {
  const decl = (await resolveDeclaration(id, ctx))[0];
  if (decl) return modulePath(ctx.rootDir, decl.getSourceFile().fileName);
  return undefined;
}

/** Package specifier for an imported symbol declared outside the project source tree. */
async function importModuleOf(id: Identifier, ctx: AnalysisContext): Promise<string | undefined> {
  const symbol = (await ctx.checker.getSymbolAtLocation(id));
  const declarations = (await ts.declarationsOf(symbol));
  for (const declaration of declarations) {
    let current: ts.Node | undefined = declaration;
    while (current) {
      if (ts.isImportDeclaration(current)) {
        const moduleSpecifier = current.moduleSpecifier;
        return ts.isStringLiteral(moduleSpecifier) ? moduleSpecifier.text : undefined;
      }
      current = current.parent;
    }
  }
  return undefined;
}

function findDecorator(cls: ClassDeclaration, name: string): Decorator | undefined {
  return decoratorsOf(cls).find((dec) => decoratorName(dec) === name);
}

function decoratorName(dec: Decorator): string | undefined {
  const expr = dec.expression;
  if (ts.isCallExpression(expr)) {
    return nodeText(expr.expression).split(".").pop();
  }
  if (ts.isIdentifier(expr)) return expr.text;
  return undefined;
}

function decoratorObjectArg(dec: Decorator): ObjectLiteralExpression | undefined {
  const expr = dec.expression;
  if (!ts.isCallExpression(expr)) return undefined;
  const arg = expr.arguments[0];
  return arg && ts.isObjectLiteralExpression(arg) ? arg : undefined;
}

function getProp(obj: ObjectLiteralExpression, name: string): Expression | undefined {
  const prop = obj.properties.find((item) =>
    (ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item))
    && propertyName(item.name) === name,
  );
  if (!prop) return undefined;
  if (ts.isPropertyAssignment(prop)) return prop.initializer;
  if (ts.isShorthandPropertyAssignment(prop)) return ts.isIdentifier(prop.name) ? prop.name : undefined;
  return undefined;
}

function toCompilerDiagnostic(diagnostic: ts.Diagnostic, rootDir: string): Diagnostic {
  const file = diagnostic.file;
  const position = file && diagnostic.start !== undefined
    ? file.getLineAndCharacterOfPosition(diagnostic.start)
    : undefined;
  return {
    severity: diagnostic.category === ts.DiagnosticCategory.Error ? "error" : "warn",
    code: `typescript-${diagnostic.code}`,
    errorCode: `TS${diagnostic.code}`,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    ...(file ? { file: sourcePath(rootDir, file.fileName) } : {}),
    ...(position ? { line: position.line + 1 } : {}),
  };
}

function stringLiteralProp(obj: ObjectLiteralExpression, name: string): string | undefined {
  const expr = getProp(obj, name);
  return expr && ts.isStringLiteral(expr) ? expr.text : undefined;
}

function numberLiteralProp(obj: ObjectLiteralExpression, name: string): number | undefined {
  const expr = getProp(obj, name);
  if (!expr || !ts.isNumericLiteral(expr)) return undefined;
  const value = Number(expr.text);
  return Number.isFinite(value) ? value : undefined;
}

function booleanLiteralProp(obj: ObjectLiteralExpression, name: string): boolean | undefined {
  const expr = getProp(obj, name);
  if (!expr || !isBooleanLiteral(expr)) return undefined;
  return expr.kind === ts.SyntaxKind.TrueKeyword;
}

function isBooleanLiteral(expr: Expression): boolean {
  return expr.kind === ts.SyntaxKind.TrueKeyword || expr.kind === ts.SyntaxKind.FalseKeyword;
}

function invalidBooleanProp(obj: ObjectLiteralExpression, name: string): boolean {
  const expr = getProp(obj, name);
  return expr !== undefined && !isBooleanLiteral(expr);
}

function arrayProp(obj: ObjectLiteralExpression, name: string): Expression[] {
  const expr = getProp(obj, name);
  return expr && ts.isArrayLiteralExpression(expr) ? [...expr.elements] : [];
}

async function operationAspectContract(expression: ts.Expression, checker: ts.TypeChecker): Promise<AspectRefNode["operation"]> {
  if (!ts.isCallExpression(expression)) return undefined;
  const origin = await apiOrigin(expression.expression, checker);
  if (origin?.name !== "defineOperationAspect"
    || !["@supacloud/app", "@supacloud/app/core", "@supacloud/app/execution"].includes(origin.module)) return undefined;
  const contract = expression.arguments[0];
  if (!contract || !ts.isObjectLiteralExpression(contract) || contract.properties.some(ts.isSpreadAssignment)) return undefined;
  const kind = stringLiteralProp(contract, "kind");
  const name = stringLiteralProp(contract, "name");
  return (kind === "route" || kind === "command" || kind === "job") && name?.trim() ? { kind, name } : undefined;
}

async function parseAspectRefs(
  expression: Expression | undefined,
  ctx: AnalysisContext,
  owner: string,
): Promise<AspectRefNode[]> {
  if (!expression) return [];
  if (!ts.isArrayLiteralExpression(expression)) {
    ctx.diagnostics.push({
      severity: "error",
      code: "dynamic-aspect-reference",
      message: `${owner} 的 aspects 必须是显式数组字面量，并且每一项必须是可解析的函数引用`,
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
      suggestion: "使用 aspects: [auditAspect, transactionAspect]，不要使用变量、调用表达式或字符串 pointcut。",
      errorCode: "SC4010",
      docsUrl: "https://supacloud.dev/errors/SC4010",
    });
    return [];
  }

  const refs: AspectRefNode[] = [];
  for (const element of expression.elements) {
    if (ts.isSpreadElement(element) || !ts.isIdentifier(element)) {
      ctx.diagnostics.push({
        severity: "error",
        code: "dynamic-aspect-reference",
        message: `${owner} 的 aspects 只能包含显式的函数标识符引用，无法静态编译 '${nodeText(element)}'`,
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        suggestion: "将 aspect 直接写入数组，例如 aspects: [auditAspect]。",
        errorCode: "SC4010",
        docsUrl: "https://supacloud.dev/errors/SC4010",
      });
      continue;
    }

    let declaration: ts.Declaration | undefined;
    for (const candidate of await resolveDeclaration(element, ctx)) {
      if (ts.isFunctionDeclaration(candidate)
        || (ts.isVariableDeclaration(candidate)
          && ts.isVariableDeclarationList(candidate.parent) && (candidate.parent.flags & ts.NodeFlags.Const) !== 0
          && candidate.initializer !== undefined
          && (ts.isArrowFunction(candidate.initializer) || ts.isFunctionExpression(candidate.initializer)
            || (await operationAspectContract(candidate.initializer, ctx.checker)) !== undefined))) {
        declaration = candidate;
        break;
      }
    }
    if (!declaration) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-aspect-reference",
        message: `${owner} 引用了 '${element.text}'，但它不是可静态解析的 aspect 函数`,
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        suggestion: "aspect 必须直接引用函数声明、箭头函数、函数表达式，或由 defineOperationAspect 使用字面量 kind/name 初始化的变量。",
        errorCode: "SC4011",
        docsUrl: "https://supacloud.dev/errors/SC4011",
      });
      continue;
    }

    const name = ts.isFunctionDeclaration(declaration)
      ? declaration.name?.text
      : ts.isVariableDeclaration(declaration)
        ? variableName(declaration)
        : undefined;
    if (!name) continue;
    const declaredFile = declaration.getSourceFile().fileName;
    const projectLocal = isProjectSourcePath(declaredFile, ctx.rootDir);
    const importModule = projectLocal ? undefined : await importModuleOf(element, ctx);
    const operation = ts.isVariableDeclaration(declaration) && declaration.initializer
      ? await operationAspectContract(declaration.initializer, ctx.checker) : undefined;
    refs.push({
      ...(operation ? { operation } : {}),
      ...(projectLocal ? { file: sourcePath(ctx.rootDir, declaredFile) } : {}),
      name,
      expression: element.text,
      ...(projectLocal ? { importPath: modulePath(ctx.rootDir, declaredFile) } : {}),
      ...(importModule === undefined ? {} : { importModule }),
    });
  }
  return refs;
}

function parseSkipAspects(
  expression: Expression | undefined,
  ctx: AnalysisContext,
  owner: string,
): AspectSkipNode[] {
  if (!expression) return [];
  if (!ts.isArrayLiteralExpression(expression)) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-skip-aspect",
      errorCode: "SC4031",
      docsUrl: "https://supacloud.dev/errors/SC4031",
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
      message: `${owner} 的 skipAspects 必须是静态数组字面量，每项必须包含字面量 name 和非空 reason`,
      suggestion: '使用 skipAspects: [{ name: "rateLimitAspect", reason: "liveness probe" }]。',
    });
    return [];
  }

  const skips: AspectSkipNode[] = [];
  for (const element of expression.elements) {
    if (ts.isSpreadElement(element) || !ts.isObjectLiteralExpression(element)) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-skip-aspect",
        errorCode: "SC4031",
        docsUrl: "https://supacloud.dev/errors/SC4031",
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        message: `${owner} 的 skipAspects 只能包含静态对象字面量 { name, reason }`,
        suggestion: '写明字面量 { name: "aspectName", reason: "explicit justification" }。',
      });
      continue;
    }
    const name = stringLiteralProp(element, "name")?.trim();
    const reason = stringLiteralProp(element, "reason")?.trim();
    if (!name || !reason) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-skip-aspect",
        errorCode: "SC4031",
        docsUrl: "https://supacloud.dev/errors/SC4031",
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        message: `${owner} 的 skipAspects 条目必须提供非空字面量 name 和 reason（禁止无理由跳过默认切面）`,
        suggestion: '补充非空字符串 reason，例如 reason: "healthcheck probe"。',
      });
      continue;
    }
    skips.push({
      name,
      reason,
      file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
      line: lineOf(element),
    });
  }
  return skips;
}

function booleanProp(obj: ObjectLiteralExpression, name: string): boolean | undefined {
  const expr = getProp(obj, name);
  if (!expr) return undefined;
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

function parseScopeProp(obj: ObjectLiteralExpression): Scope | undefined {
  const scope = stringLiteralProp(obj, "scope");
  return scope && isScope(scope) ? scope : undefined;
}

function parseBindingOptions(args: readonly Expression[], defaultName: string): {
  name: string;
  transform?: "number" | "boolean" | "string";
  default?: unknown;
} {
  let name = defaultName;
  let transform: "number" | "boolean" | "string" | undefined;
  let defaultValue: unknown;

  const first = args[0];
  const second = args[1];

  if (first && ts.isStringLiteral(first)) {
    name = first.text;
  } else if (first && ts.isObjectLiteralExpression(first)) {
    const nameProp = getProp(first, "name");
    if (nameProp && ts.isStringLiteral(nameProp)) {
      name = nameProp.text;
    }
    const trProp = getProp(first, "transform");
    if (trProp && ts.isStringLiteral(trProp)) {
      const val = trProp.text;
      if (val === "number" || val === "boolean" || val === "string") {
        transform = val;
      }
    }
    const defProp = getProp(first, "default");
    if (defProp) {
      defaultValue = parseLiteralValue(defProp);
    }
  }

  if (second && ts.isObjectLiteralExpression(second)) {
    const trProp = getProp(second, "transform");
    if (trProp && ts.isStringLiteral(trProp)) {
      const val = trProp.text;
      if (val === "number" || val === "boolean" || val === "string") {
        transform = val;
      }
    }
    const defProp = getProp(second, "default");
    if (defProp) {
      defaultValue = parseLiteralValue(defProp);
    }
  }

  return { name, ...(transform ? { transform } : {}), default: defaultValue };
}

function parseLiteralValue(node: AstNode): unknown {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map(parseLiteralValue);
  }
  if (ts.isObjectLiteralExpression(node)) {
    return parseObjectLiteralValues(node);
  }
  return undefined;
}

function parseObjectLiteralValues(obj: ObjectLiteralExpression): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = propertyName(prop.name);
      const init = prop.initializer;
      if (init) {
        result[name] = parseLiteralValue(init);
      }
    }
  }
  return result;
}

/** Absolute path -> posix-style module path relative to rootDir without extension (for import generation). */
function modulePath(rootDir: string, absFile: string): string {
  return sourcePath(rootDir, absFile).replace(/\.(ts|tsx|js|mts|cts)$/, "");
}

/** Absolute path -> posix-style source file path relative to rootDir (keeping extension, for diagnostic location). */
function sourcePath(rootDir: string, absFile: string): string {
  return relative(rootDir, absFile).split(sep).join("/");
}

/** Strip syntax-only wrappers; never evaluate arbitrary resource expressions. */
function unwrapInfraResourceExpression(value: Expression): Expression {
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)
    || ts.isTypeAssertion(value) || ts.isSatisfiesExpression(value)
    || ts.isNonNullExpression(value)) {
    value = value.expression;
  }
  return value;
}

/** A present but unsupported declaration must not look like an omitted field. */
function infraResourceProp(obj: ObjectLiteralExpression, name: "resources" | "uses", ctx: AnalysisContext): Expression | undefined {
  const members = obj.properties.filter((member) => "name" in member && member.name && propertyName(member.name) === name);
  if (members.length === 0) return undefined;
  const member = members[0]!;
  if (members.length !== 1 || !ts.isPropertyAssignment(member)
    || ts.isComputedPropertyName(member.name) || obj.properties.some(ts.isSpreadAssignment)) {
    pushResourceError(ctx, "unknown-resource", `${name} 必须是唯一、显式的静态属性，且不能被对象展开覆盖`,
      sourcePath(ctx.rootDir, obj.getSourceFile().fileName), lineOf(member),
      `使用 ${name}: [...]，不要使用简写属性、计算属性或对象展开。`);
    return undefined;
  }
  return member.initializer;
}

function indexInfraResource(cls: ClassDeclaration, className: string, sf: SourceFile, ctx: AnalysisContext): void {
  const decorator = findDecorator(cls, "InfraResource");
  if (!decorator) return;
  const file = sourcePath(ctx.rootDir, sf.fileName);
  const line = lineOf(cls);
  const options = decoratorObjectArg(decorator);
  if (!options || options.properties.some((property) => !ts.isPropertyAssignment(property)
    || ts.isComputedPropertyName(property.name))
    || new Set(options.properties.map((property) => "name" in property && property.name && propertyName(property.name))).size !== options.properties.length) {
    pushResourceError(ctx, "invalid-resource-kind", "@InfraResource 需要静态的 { name, kind } 对象参数", file, line,
      "使用 @InfraResource({ name: \"orders-db\", kind: \"database\" })，不要使用对象展开或重复属性。");
    return;
  }
  const logicalName = stringLiteralProp(options, "name");
  const kindValue = stringLiteralProp(options, "kind");
  if (!logicalName || logicalName.trim().length === 0) {
    pushResourceError(ctx, "invalid-resource-kind", "@InfraResource 缺少非空 name", file, line,
      "为资源提供一个跨环境稳定的非空逻辑名称。");
    return;
  }
  if (!kindValue || !isInfraResourceKind(kindValue)) {
    pushResourceError(ctx, "invalid-resource-kind", `@InfraResource '${logicalName}' 的 kind 无效：${kindValue ?? "<missing>"}`,
      file, line, `kind 必须是 ${INFRA_RESOURCE_KINDS.join(" | ")} 之一。`);
    return;
  }
  const existing = ctx.infraResourceClasses.get(logicalName);
  if (existing && existing !== cls) {
    pushResourceError(ctx, "duplicate-resource", `资源逻辑名 '${logicalName}' 已被 ${existing.name?.text ?? "<anonymous>"} 声明`,
      file, line, "为每个逻辑资源保留一个声明类，或改用不同的 name。");
    return;
  }
  ctx.infraResourceClasses.set(logicalName, cls);
  ctx.infraResources.set(cls, {
    name: logicalName, kind: kindValue, className, file, line,
    importPath: modulePath(ctx.rootDir, sf.fileName),
  });
}

/** Resolve the actual declaration, not a project-global class-name fallback. */
async function resolveInfraResourceRef(el: Expression, ctx: AnalysisContext, owner: string, file: string, line: number): Promise<string | undefined> {
  const unwrapped = unwrapInfraResourceExpression(unwrapForwardRef(unwrapInfraResourceExpression(el)));
  const identifier = ts.isIdentifier(unwrapped) ? unwrapped
    : ts.isPropertyAccessExpression(unwrapped) && ts.isIdentifier(unwrapped.name) ? unwrapped.name : undefined;
  let symbol = identifier ? (await ctx.checker.getSymbolAtLocation(identifier)) : undefined;
  const visited = new Set<TsSymbol>();
  while (symbol && (symbol.flags & ts.SymbolFlags.Alias) && !visited.has(symbol)) {
    visited.add(symbol);
    symbol = (await ctx.checker.getAliasedSymbol(symbol));
  }
  const declaration = (await ts.declarationsOf(symbol)).find(ts.isClassDeclaration);
  const resource = declaration ? ctx.infraResources.get(declaration) : undefined;
  if (!resource) {
    pushResourceError(ctx, "unknown-resource", `${owner} 引用的资源 '${nodeText(el)}' 未声明为 @InfraResource`,
      file, line, "引用实际声明了 @InfraResource({ name, kind }) 的类，不能依赖其他文件的同名类。");
    return undefined;
  }
  return resource.name;
}

async function parseModuleInfraResources(value: Expression | undefined, ctx: AnalysisContext, owner: string, file: string, line: number): Promise<Set<string>> {
  const names = new Set<string>();
  if (!value) return names;
  const array = unwrapInfraResourceExpression(value);
  if (!ts.isArrayLiteralExpression(array)) {
    pushResourceError(ctx, "unknown-resource", `${owner} 的 resources 必须是静态数组`, file, line,
      "使用 resources: [ResourceClass]；省略该属性表示不声明资源。");
    return names;
  }
  for (const element of array.elements) {
    const resource = (await resolveInfraResourceRef(element, ctx, owner, file, lineOf(element)));
    if (resource) names.add(resource);
  }
  return names;
}

async function parseInfraResourceUseRefs(value: Expression | undefined, ctx: AnalysisContext, owner: string, file: string, line: number): Promise<InfraResourceUseRef[]> {
  if (!value) return [];
  const array = unwrapInfraResourceExpression(value);
  if (!ts.isArrayLiteralExpression(array)) {
    pushResourceError(ctx, "unknown-resource", `${owner} 的 uses 必须是静态数组`, file, line,
      "使用 uses: [{ resource: ResourceClass, operations: [\"read\"] }]。");
    return [];
  }
  const uses = new Map<string, Set<InfraResourceOperation>>();
  for (const element of array.elements) {
    const entry = unwrapInfraResourceExpression(element);
    if (!ts.isObjectLiteralExpression(entry)
      || entry.properties.some((property) => !ts.isPropertyAssignment(property)
        || ts.isComputedPropertyName(property.name)
        || !["resource", "operations"].includes(propertyName(property.name)))
      || new Set(entry.properties.map((property) => "name" in property && property.name && propertyName(property.name))).size !== entry.properties.length) {
      pushResourceError(ctx, "unknown-resource", `${owner} 的 uses 项必须是显式的 { resource, operations } 对象`,
        file, lineOf(element), "使用显式属性，不要使用对象/数组展开、简写、计算属性或重复属性。");
      continue;
    }
    const resourceEl = getProp(entry, "resource");
    if (!resourceEl) {
      pushResourceError(ctx, "unknown-resource", `${owner} 的 uses 项缺少 resource`, file, lineOf(entry),
        "在该 uses 项中显式指定 resource: ResourceClass。");
      continue;
    }
    const resource = (await resolveInfraResourceRef(resourceEl, ctx, owner, file, lineOf(resourceEl)));
    if (!resource) continue;
    const operationsEl = getProp(entry, "operations");
    const operations = new Set<InfraResourceOperation>();
    if (operationsEl === undefined) {
      operations.add("read");
    } else {
      const operationArray = unwrapInfraResourceExpression(operationsEl);
      if (!ts.isArrayLiteralExpression(operationArray) || operationArray.elements.length === 0) {
        pushResourceError(ctx, "invalid-resource-operation", `${owner} 对资源 '${resource}' 的 operations 必须是非空静态数组`,
          file, lineOf(operationsEl), "仅省略 operations 时默认 read；显式填写时必须包含有效操作。");
        continue;
      }
      let invalid = false;
      for (const operationEl of operationArray.elements) {
        const operation = unwrapInfraResourceExpression(operationEl);
        if (!ts.isStringLiteral(operation) || !isInfraResourceOperation(operation.text)) {
          pushResourceError(ctx, "invalid-resource-operation", `${owner} 对资源 '${resource}' 声明了无效操作 '${nodeText(operationEl)}'`,
            file, lineOf(operationEl), `operations 只能包含字符串字面量 ${INFRA_RESOURCE_OPERATIONS.join(" | ")}。`);
          invalid = true;
          continue;
        }
        operations.add(operation.text);
      }
      if (invalid) continue;
    }
    const merged = uses.get(resource) ?? new Set<InfraResourceOperation>();
    for (const operation of operations) merged.add(operation);
    uses.set(resource, merged);
  }
  return [...uses.entries()].sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([resource, operations]) => ({ resource, operations: INFRA_RESOURCE_OPERATIONS.filter((operation) => operations.has(operation)) }));
}

function rejectUndeclaredResourceUses(uses: InfraResourceUseRef[], declared: Set<string>, ctx: AnalysisContext, owner: string, file: string, line: number): void {
  for (const use of uses) {
    if (declared.has(use.resource)) continue;
    pushResourceError(ctx, "undeclared-resource-use", `${owner} 使用了模块未声明的资源 '${use.resource}'`,
      file, line, "在所属 @Module({ resources: [...] }) 中声明该资源；自动注册的 standalone command 同样受 root/app 模块约束。");
  }
}

function pushResourceError(ctx: AnalysisContext, code: string, message: string, file: string, line: number, suggestion: string): void {
  ctx.diagnostics.push({ severity: "error", code, message, file, line, suggestion });
}


function warn(
  ctx: AnalysisContext,
  code: string,
  message: string,
  file?: string,
  line?: number,
): void {
  ctx.diagnostics.push({
    severity: "warn", code, message,
    ...(file === undefined ? {} : { file }), ...(line === undefined ? {} : { line }),
  });
}
