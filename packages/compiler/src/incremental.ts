import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { compileProject } from "./compile";
import { graphqlInputPaths } from "./graphql-inputs";
import type {
  CompileOptions,
  CompileResult,
  CompileStats,
  DependencyGraphCache,
  ModuleNode,
} from "./types";

/**
 * Bumped whenever generated AOT runtime templates, validators, serializers,
 * or public contract emitters change semantics without source edits.
 */
export const COMPILER_CODEGEN_TEMPLATE_EPOCH = "supacloud-compiler-aot-v3-2026-12";

export interface CompilerEnvDescriptor {
  readonly bunVersion: string;
  readonly nodeVersion: string;
  readonly typeboxVersion: string;
  readonly compilerVersion: string;
  readonly semanticPolicyVersion: string;
  readonly codegenTemplateEpoch: string;
}

function readJsonVersionSafe(pkgJsonPath: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim().length > 0
      ? parsed.version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

let cachedDefaultEnvDescriptor: CompilerEnvDescriptor | undefined;

function detectDefaultCompilerEnvDescriptor(): CompilerEnvDescriptor {
  if (cachedDefaultEnvDescriptor) return cachedDefaultEnvDescriptor;
  let compilerVersion = "0.0.0-embedded";
  let typeboxVersion = "1.x-embedded";
  try {
    const selfDir = dirname(fileURLToPath(import.meta.url));
    compilerVersion =
      readJsonVersionSafe(resolve(selfDir, "../package.json"))
      ?? readJsonVersionSafe(resolve(selfDir, "../../package.json"))
      ?? compilerVersion;
    typeboxVersion =
      readJsonVersionSafe(resolve(selfDir, "../node_modules/typebox/package.json"))
      ?? readJsonVersionSafe(resolve(selfDir, "../../../node_modules/typebox/package.json"))
      ?? typeboxVersion;
  } catch {
    // Standalone compiled single-file binaries run from `$bunfs` virtual paths.
  }
  cachedDefaultEnvDescriptor = Object.freeze({
    bunVersion: typeof Bun !== "undefined" && typeof Bun.version === "string" ? Bun.version : "no-bun",
    nodeVersion: typeof process !== "undefined" && typeof process.version === "string" ? process.version : "no-node",
    typeboxVersion,
    compilerVersion,
    semanticPolicyVersion: "semantic-governance-v1",
    codegenTemplateEpoch: COMPILER_CODEGEN_TEMPLATE_EPOCH,
  });
  return cachedDefaultEnvDescriptor;
}

let cachedDefaultEnvDigest: string | undefined;

/**
 * Computes a deterministic SHA-256 environment salt across Bun runtime,
 * TypeBox AOT codegen version, `@supacloud/compiler` version, semantic governance
 * policy version, and codegen template epoch.
 */
export function computeCompilerEnvDigest(overrides?: Partial<CompilerEnvDescriptor>): string {
  if (!overrides && cachedDefaultEnvDigest) return cachedDefaultEnvDigest;
  const base = detectDefaultCompilerEnvDescriptor();
  const effective: CompilerEnvDescriptor = overrides ? { ...base, ...overrides } : base;
  const digest = createHash("sha256")
    .update(JSON.stringify([
      effective.bunVersion,
      effective.nodeVersion,
      effective.typeboxVersion,
      effective.compilerVersion,
      effective.semanticPolicyVersion,
      effective.codegenTemplateEpoch,
    ]))
    .digest("hex");
  if (!overrides) cachedDefaultEnvDigest = digest;
  return digest;
}

/**
 * Verifies that `cache` was populated under `expectedEnvDigest`; if a toolchain
 * or template epoch upgrade occurred (or an un-salted pre-populated cache is
 * passed in), clears all cached maps in-place and stamps `expectedEnvDigest`.
 * Returns `true` when the cache salt matched and entries were preserved.
 */
export function ensureCompilerEnvCache(
  cache: DependencyGraphCache | undefined,
  expectedEnvDigest = computeCompilerEnvDigest(),
): boolean {
  if (!cache) return true;
  if (cache.compilerEnvDigest === expectedEnvDigest) {
    return true;
  }
  const hasExistingEntries =
    cache.modules.size > 0
    || cache.fileHashes.size > 0
    || (cache.generatedHashes?.size ?? 0) > 0
    || cache.stageCache !== undefined;
  if (cache.compilerEnvDigest !== undefined || hasExistingEntries) {
    cache.modules.clear();
    cache.fileHashes.clear();
    cache.generatedHashes?.clear();
    cache.fileAnalysisByFile?.clear();
    cache.fileImportsByFile?.clear();
    cache.commandBoundaryByFile?.clear();
    cache.strictFileImportsByFile?.clear();
    cache.productionSafetyByFile?.clear();
    cache.generatedSafetyByFile?.clear();
    delete cache.stageCache;
    delete cache.dependencyGraph;
    cache.compilerEnvDigest = expectedEnvDigest;
    return false;
  }
  cache.compilerEnvDigest = expectedEnvDigest;
  return true;
}

export interface IncrementalCompileResult extends CompileResult {
  stats: CompileStats;
}

export interface IncrementalCompiler {
  compile(options: CompileOptions, changedPaths?: string[]): Promise<IncrementalCompileResult>;
  reset(): Promise<void>;
  getCache?(): DependencyGraphCache;
}

export function createDependencyGraphCache(envDigest = computeCompilerEnvDigest()): DependencyGraphCache {
  return {
    compilerEnvDigest: envDigest,
    modules: new Map(),
    fileHashes: new Map(),
    generatedHashes: new Map(),
  };
}

interface Snapshot {
  files: Record<string, string>;
  optionsKey: string;
}

function collectOwnedFilesByModule(cache: DependencyGraphCache): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  for (const [modName, entry] of cache.modules.entries()) {
    map.set(modName, entry.ownedFiles);
  }
  return map;
}

/** Keeps a process-local source snapshot and reuses the last result on cache hits. */
export function createIncrementalCompiler(): IncrementalCompiler {
  let previousSnapshot: Snapshot | undefined;
  let previousResult: CompileResult | undefined;
  let previousCache: DependencyGraphCache | undefined;
  const cache: DependencyGraphCache = createDependencyGraphCache();

  return {
    async compile(options, changedPaths): Promise<IncrementalCompileResult> {
      const totalStart = performance.now();
      const optionsKey = optionsKeyOf(options);
      const graphqlPaths = options.graphql ? new Set(graphqlInputPaths(options).map((p) => resolve(p))) : undefined;
      const rootDirAbs = resolve(options.rootDir);
      const touchesGraphql = Boolean(
        graphqlPaths
        && graphqlPaths.size > 0
        && changedPaths?.some((p) => graphqlPaths.has(isAbsolute(p) ? resolve(p) : resolve(rootDirAbs, p))),
      );
      const snapshotStart = performance.now();
      const snapshot = !touchesGraphql && changedPaths && previousSnapshot && previousSnapshot.optionsKey === optionsKey
        ? await updateSnapshot(previousSnapshot, options, changedPaths)
        : await createSnapshot(options);
      const snapshotMs = Number((performance.now() - snapshotStart).toFixed(3));
      const changedFiles = changedPaths && previousSnapshot
        ? diffFiles(previousSnapshot.files, snapshot.files)
        : diffFiles(previousSnapshot?.files, snapshot.files);
      const activeCache = options.cache ?? cache;
      const envFresh = ensureCompilerEnvCache(activeCache);
      // Record unchanged graph inputs, but always rerun the mandatory type gates.
      const cacheHit = Boolean(
        envFresh
        && previousSnapshot
        && previousSnapshot.optionsKey === snapshot.optionsKey
        && previousCache === activeCache
        && changedFiles.length === 0,
      );

      if (!activeCache.dependencyGraph && previousResult) {
        activeCache.dependencyGraph = new ModuleDependencyGraph(
          previousResult.graph.modules,
          collectOwnedFilesByModule(activeCache),
        );
      }
      const compileStart = performance.now();
      const result = await compileProject({
        ...options,
        cache: activeCache,
        changedPaths: changedFiles,
      });
      const compileMs = Number((performance.now() - compileStart).toFixed(3));
      const totalMs = Number((performance.now() - totalStart).toFixed(3));
      const ownedFilesByModule = collectOwnedFilesByModule(activeCache);
      const affectedModules = previousResult
        ? findAffectedModules(previousResult.graph.modules, result.graph.modules, changedFiles, ownedFilesByModule)
        : result.graph.modules.map((module) => module.name);
      const reusedModules = result.graph.cacheStats?.reusedModules ?? [];
      const reanalyzedModules = result.graph.cacheStats?.reanalyzedModules ?? affectedModules;
      const totalModules = reusedModules.length + reanalyzedModules.length;
      const moduleCacheHitRatio = totalModules > 0 ? Number((reusedModules.length / totalModules).toFixed(4)) : 1;
      if (activeCache) {
        activeCache.dependencyGraph = new ModuleDependencyGraph(
          result.graph.modules,
          ownedFilesByModule,
        );
      }
      const stats: CompileStats = {
        cacheHit: cacheHit && !result.diagnostics.some(({ severity }) => severity === "error"),
        changedFiles,
        affectedModules,
        reusedModules,
        reanalyzedModules,
        timingsMs: { snapshotMs, compileMs, totalMs },
        moduleCacheHitRatio,
        ...(result.stats?.reusedStages ? { reusedStages: result.stats.reusedStages } : {}),
        ...(result.stats?.regeneratedStages ? { regeneratedStages: result.stats.regeneratedStages } : {}),
        ...(result.stats?.semanticHash ? { semanticHash: result.stats.semanticHash } : {}),
        ...(result.stats?.contractStageHash ? { contractStageHash: result.stats.contractStageHash } : {}),
      };
      previousSnapshot = snapshot;
      previousResult = result;
      previousCache = activeCache;
      return { ...result, stats };
    },
    async reset(): Promise<void> {
      previousSnapshot = undefined;
      previousResult = undefined;
      previousCache = undefined;
      cache.modules.clear();
      cache.fileHashes.clear();
      cache.generatedHashes?.clear();
      cache.fileAnalysisByFile?.clear();
      cache.fileImportsByFile?.clear();
      cache.commandBoundaryByFile?.clear();
      cache.strictFileImportsByFile?.clear();
      cache.productionSafetyByFile?.clear();
      cache.generatedSafetyByFile?.clear();
      delete cache.stageCache;
      delete cache.dependencyGraph;
      await cache.programSession?.reset();
    },
    getCache(): DependencyGraphCache {
      return cache;
    },
  };
}

async function readSourceBytes(path: string): Promise<Uint8Array | Buffer> {
  if (typeof Bun !== "undefined" && typeof Bun.file === "function") {
    return Bun.file(path).bytes();
  }
  return readFile(path);
}

function resolveProjectRoot(options: CompileOptions): string {
  const rootDir = resolve(options.rootDir);
  const outDir = resolve(options.outDir);
  return dirname(outDir) === rootDir ? rootDir : dirname(rootDir);
}

function isConfiguredDatabaseGovernanceInput(
  options: CompileOptions,
  absolutePath: string,
  outDir: string,
): boolean {
  if (!options.databaseGovernance || options.databaseGovernance.mode === "off") return false;
  const dbRoot = resolve(options.rootDir, options.databaseGovernance.projectRoot ?? ".");
  const local = relative(dbRoot, absolutePath);
  const output = relative(outDir, absolutePath);
  return local !== ".." && !local.startsWith(`..${sep}`)
    && output !== "" && (output === ".." || output.startsWith(`..${sep}`))
    && !local.split(sep).some((part) => ["node_modules", ".git", ".wt", ".worktrees", "dist", "output"].includes(part))
    && /\.(?:sql|json|zmodel|[cm]?[jt]s)$/.test(absolutePath);
}

function configuredExternalInputPaths(options: CompileOptions): string[] {
  const projectRoot = resolveProjectRoot(options);
  const out: string[] = [...graphqlInputPaths(options)];
  if (options.zmodel) {
    const zmodelPath = isAbsolute(options.zmodel)
      ? resolve(options.zmodel)
      : resolve(projectRoot, options.zmodel);
    out.push(zmodelPath);
  }
  if (options.databaseGovernance && options.databaseGovernance.mode !== "off") {
    const dbRoot = resolve(options.rootDir, options.databaseGovernance.projectRoot ?? ".");
    out.push(resolve(dbRoot, options.databaseGovernance.moduleFile ?? "db/modules.ts"));
    out.push(resolve(dbRoot, "database.sources.json"));
    if (options.databaseGovernance.rpcBoundary) {
      for (const relPath of [
        options.databaseGovernance.rpcBoundary.registry,
        options.databaseGovernance.rpcBoundary.catalog,
      ]) {
        if (relPath) out.push(resolve(dbRoot, relPath));
      }
    }
  }
  return out;
}

async function updateSnapshot(previous: Snapshot, options: CompileOptions, changedPaths: string[]): Promise<Snapshot> {
  const rootDir = resolve(options.rootDir);
  const outDir = resolve(options.outDir);
  const explicitAllowed = new Set(configuredExternalInputPaths(options));
  const files = { ...previous.files };
  await Promise.all(
    changedPaths.map(async (changedPath) => {
      const absolutePath = isAbsolute(changedPath) ? resolve(changedPath) : resolve(rootDir, changedPath);
      if (absolutePath === outDir || absolutePath.startsWith(`${outDir}${sep}`)) return;
      const relativeChangedPath = relative(rootDir, absolutePath);
      const relativePath = relativeChangedPath.split(sep).join("/");
      const isOutsideRoot = relativeChangedPath === ".." || relativeChangedPath.startsWith(`..${sep}`);
      const isDbGovInput = isConfiguredDatabaseGovernanceInput(options, absolutePath, outDir);
      if (isOutsideRoot && !explicitAllowed.has(absolutePath) && !isDbGovInput && !(relativePath in previous.files)) {
        return;
      }
      if (!isOutsideRoot && !/\.(tsx?|mts|cts|zmodel|sql)$/.test(absolutePath) && !explicitAllowed.has(absolutePath) && !isDbGovInput && !(relativePath in previous.files)) {
        return;
      }
      try {
        await access(absolutePath);
        const content = await readSourceBytes(absolutePath);
        files[relativePath] = createHash("sha256").update(content).digest("hex");
      } catch {
        if (explicitAllowed.has(absolutePath)) {
          files[relativePath] = "missing";
        } else {
          delete files[relativePath];
        }
      }
    }),
  );
  return { files, optionsKey: optionsKeyOf(options) };
}

async function listDatabaseGovernanceInputsIfPresent(dirPath: string, outDir: string): Promise<string[]> {
  const result: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        if (["node_modules", ".git", ".wt", ".worktrees", "dist", "output"].includes(entry.name) || path === outDir) continue;
        await visit(path);
      } else if (/\.(?:sql|json|zmodel|[cm]?[jt]s)$/.test(entry.name)) {
        result.push(path);
      }
    }
  };
  await visit(dirPath);
  return result.sort();
}

async function createSnapshot(options: CompileOptions): Promise<Snapshot> {
  const rootDir = resolve(options.rootDir);
  const outDir = resolve(options.outDir);
  const projectRoot = resolveProjectRoot(options);
  const paths = await listSourceFiles(rootDir, outDir);
  const files: Record<string, string> = {};
  const entries = await Promise.all(
    paths.map(async (path) => {
      const content = await readSourceBytes(path);
      const key = relative(rootDir, path).split(sep).join("/");
      return [key, createHash("sha256").update(content).digest("hex")] as const;
    }),
  );
  for (const [key, hash] of entries) files[key] = hash;

  // Also track auto-discovered ZModel and SQL governance directories inside projectRoot when rootDir is a subdirectory (e.g. `src/`).
  if (projectRoot !== rootDir) {
    for (const candidateRel of ["zenstack/schema.zmodel", "prisma/schema.zmodel", "schema.zmodel"]) {
      const full = resolve(projectRoot, candidateRel);
      try {
        await access(full);
        const content = await readSourceBytes(full);
        const key = relative(rootDir, full).split(sep).join("/");
        files[key] = createHash("sha256").update(content).digest("hex");
      } catch {
        // Optional auto-discovered schema file not present.
      }
    }
    for (const sqlDirRel of ["migrations", "supabase/migrations", "db/migrations", "db/migration-candidates", "db/policies"]) {
      const sqlDir = resolve(projectRoot, sqlDirRel);
      const sqlFiles = await listSqlAndZmodelFilesIfPresent(sqlDir, outDir);
      for (const sqlFile of sqlFiles) {
        const content = await readSourceBytes(sqlFile);
        const key = relative(rootDir, sqlFile).split(sep).join("/");
        files[key] = createHash("sha256").update(content).digest("hex");
      }
    }
  }

  if (options.databaseGovernance && options.databaseGovernance.mode !== "off") {
    const dbRoot = resolve(options.rootDir, options.databaseGovernance.projectRoot ?? ".");
    for (const govDir of ["db", "migrations", "supabase", "zenstack", "prisma", "tests"]) {
      const govFiles = await listDatabaseGovernanceInputsIfPresent(resolve(dbRoot, govDir), outDir);
      for (const govFile of govFiles) {
        const content = await readSourceBytes(govFile);
        const key = relative(rootDir, govFile).split(sep).join("/");
        files[key] = createHash("sha256").update(content).digest("hex");
      }
    }
  }

  for (const path of configuredExternalInputPaths(options)) {
    const key = relative(rootDir, path).split(sep).join("/");
    try {
      const content = await readSourceBytes(path);
      files[key] = createHash("sha256").update(content).digest("hex");
    } catch {
      files[key] = "missing";
    }
  }
  return { files, optionsKey: optionsKeyOf(options) };
}

function optionsKeyOf(options: CompileOptions): string {
  return JSON.stringify({
    compilerEnvDigest: computeCompilerEnvDigest(),
    rootDir: resolve(options.rootDir),
    outDir: resolve(options.outDir),
    include: options.include,
    strict: options.strict,
    writeOnError: options.writeOnError,
    zmodel: options.zmodel,
    governance: options.governance,
    architectureRules: options.architectureRules,
    hygiene: options.hygiene,
    strictDeprecations: options.strictDeprecations,
    strictExplicitAspectOrder: options.strictExplicitAspectOrder,
    defaultAspects: options.defaultAspects,
    aspectPolicies: options.aspectPolicies,
    aspectRules: options.aspectRules,
    fabrics: options.fabrics,
    contracts: options.contracts,
    storageBuckets: options.storageBuckets,
    imagePresets: options.imagePresets,
    cacheGovernance: options.cacheGovernance,
    queueGovernance: options.queueGovernance,
    permissions: options.permissions,
    requireRoutePermissions: options.requireRoutePermissions,
    moduleBoundaryPreset: options.moduleBoundaryPreset,
    moduleBoundaries: options.moduleBoundaries,
    allowRouteCommandBindings: options.allowRouteCommandBindings,
    commandCapabilities: options.commandCapabilities,
    disallowControllerDirectDb: options.disallowControllerDirectDb,
    requireRouteContracts: options.requireRouteContracts,
    detectOrphanModules: options.detectOrphanModules,
    generateClient: options.generateClient,
    standaloneClientTypes: options.standaloneClientTypes,
    generateWebMcp: options.generateWebMcp,
    webMcp: options.webMcp,
    generateOpenApi: options.generateOpenApi,
    openApi: options.openApi,
    generatePermissions: options.generatePermissions,
    generateHealth: options.generateHealth,
    generateFeatureManifest: options.generateFeatureManifest,
    generateCommandContracts: options.generateCommandContracts,
    generateFactories: options.generateFactories,
    generateUiCatalog: options.generateUiCatalog,
    generateRlsMatrixTests: options.generateRlsMatrixTests,
    generateAiDigest: options.generateAiDigest,
    generateFsm: options.generateFsm,
    generateHybridSearch: options.generateHybridSearch,
    generateDevPersonas: options.generateDevPersonas,
    generateContractSnapshot: options.generateContractSnapshot,
    generateCacheTags: options.generateCacheTags,
    generateQueryBridge: options.generateQueryBridge,
    generateOutboxEvents: options.generateOutboxEvents,
    generateApprovals: options.generateApprovals,
    generateApiSmoke: options.generateApiSmoke,
    generateI18n: options.generateI18n,
    generateOfficeContracts: options.generateOfficeContracts,
    generateSqlRowMappers: options.generateSqlRowMappers,
    generateRouteValidators: options.generateRouteValidators,
    generateRouteDecoders: options.generateRouteDecoders,
    generateResponseSerializers: options.generateResponseSerializers,
    generateValidators: options.generateValidators,
    omitRuntimeSchemas: options.omitRuntimeSchemas,
    warnOnAotFallback: options.warnOnAotFallback,
    requireStaticAot: options.requireStaticAot,
    aotDependencies: options.aotDependencies,
    envSchema: options.envSchema,
    piiRedactors: options.piiRedactors,
    typeSafety: options.typeSafety,
    databaseGovernance: options.databaseGovernance && {
      ...options.databaseGovernance,
      databaseUrl: undefined,
    },
    effect: options.effect,
    treeShakeUnusedProviders: options.treeShakeUnusedProviders,
    graphql: options.graphql,
  });
}

async function listSqlAndZmodelFilesIfPresent(dirPath: string, outDir: string): Promise<string[]> {
  const result: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git" || path === outDir) continue;
        await visit(path);
      } else if (/\.(sql|zmodel)$/.test(entry.name)) {
        result.push(path);
      }
    }
  };
  await visit(dirPath);
  return result.sort();
}

async function listSourceFiles(rootDir: string, outDir: string): Promise<string[]> {
  const result: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git" || path === outDir) continue;
        await visit(path);
      } else if (/\.(tsx?|mts|cts|zmodel|sql)$/.test(entry.name)) {
        result.push(path);
      }
    }
  };
  await visit(rootDir);
  return result.sort();
}

function diffFiles(previous: Record<string, string> | undefined, current: Record<string, string>): string[] {
  if (!previous) return Object.keys(current);
  const names = new Set([...Object.keys(previous), ...Object.keys(current)]);
  return [...names].filter((name) => previous[name] !== current[name]).sort();
}

/**
 * Angular Ivy-inspired module dependency graph.
 * Tracks forward module imports, reverse dependent relationships, and file ownership
 * (including schemaImports, commands, aspects, jobs, featureSpecs, and transitive ownedFiles)
 * to compute precise affected module subgraphs during incremental compilation.
 */
export class ModuleDependencyGraph {
  private readonly imports = new Map<string, Set<string>>();
  private readonly dependents = new Map<string, Set<string>>();
  private readonly fileOwners = new Map<string, Set<string>>();
  private readonly moduleMap = new Map<string, ModuleNode>();

  constructor(
    modules: ModuleNode[] = [],
    ownedFilesByModule?: ReadonlyMap<string, readonly string[]>,
  ) {
    this.rebuild(modules, ownedFilesByModule);
  }

  rebuild(
    modules: ModuleNode[],
    ownedFilesByModule?: ReadonlyMap<string, readonly string[]>,
  ): void {
    this.imports.clear();
    this.dependents.clear();
    this.fileOwners.clear();
    this.moduleMap.clear();

    for (const mod of modules) {
      this.moduleMap.set(mod.name, mod);
      this.imports.set(mod.name, new Set(mod.imports));
      if (!this.dependents.has(mod.name)) {
        this.dependents.set(mod.name, new Set());
      }
      this.indexFile(mod.file, mod.name);
      if (mod.featureSpec?.file) this.indexFile(mod.featureSpec.file, mod.name);
      for (const aspect of mod.aspects ?? []) {
        if (aspect.importPath) this.indexFile(aspect.importPath, mod.name);
        if (aspect.file) this.indexFile(aspect.file, mod.name);
      }
      for (const p of mod.providers) {
        if (p.importPath) this.indexFile(p.importPath, mod.name);
        if (p.file) this.indexFile(p.file, mod.name);
      }
      for (const c of mod.controllers) {
        if (c.importPath) this.indexFile(c.importPath, mod.name);
        if (c.file) this.indexFile(c.file, mod.name);
        for (const schemaImport of Object.values(c.schemaImports ?? {})) {
          this.indexFile(schemaImport, mod.name);
        }
        for (const r of c.routes) {
          for (const aspect of r.aspects ?? []) {
            if (aspect.importPath) this.indexFile(aspect.importPath, mod.name);
            if (aspect.file) this.indexFile(aspect.file, mod.name);
          }
        }
      }
      for (const cmd of mod.commands) {
        if (cmd.file) this.indexFile(cmd.file, mod.name);
        for (const schemaImport of Object.values(cmd.schemaImports ?? {})) {
          this.indexFile(schemaImport, mod.name);
        }
        for (const aspect of cmd.aspects ?? []) {
          if (aspect.importPath) this.indexFile(aspect.importPath, mod.name);
          if (aspect.file) this.indexFile(aspect.file, mod.name);
        }
      }
      for (const job of mod.jobs ?? []) {
        if (job.file) this.indexFile(job.file, mod.name);
        for (const schemaImport of Object.values(job.schemaImports ?? {})) {
          this.indexFile(schemaImport, mod.name);
        }
        for (const aspect of job.aspects ?? []) {
          if (aspect.importPath) this.indexFile(aspect.importPath, mod.name);
          if (aspect.file) this.indexFile(aspect.file, mod.name);
        }
      }
      for (const ownedFile of ownedFilesByModule?.get(mod.name) ?? []) {
        this.indexFile(ownedFile, mod.name);
      }
    }

    for (const [modName, imps] of this.imports.entries()) {
      for (const imp of imps) {
        if (!this.dependents.has(imp)) {
          this.dependents.set(imp, new Set());
        }
        const dependents = this.dependents.get(imp);
        if (dependents) dependents.add(modName);
      }
    }
  }

  private indexFile(path: string | undefined, moduleName: string): void {
    if (!path) return;
    const normalized = path.replace(/^\.\//, "").replace(/\.(tsx?|mts|cts)$/, "");
    if (!this.fileOwners.has(normalized)) {
      this.fileOwners.set(normalized, new Set());
    }
    const owners = this.fileOwners.get(normalized);
    if (owners) owners.add(moduleName);
  }

  getModulesOwningFile(filePath: string): string[] {
    const normalized = filePath.replace(/^\.\//, "").replace(/\.(tsx?|mts|cts)$/, "");
    return Array.from(this.fileOwners.get(normalized) ?? []);
  }

  getAffectedModules(changedFiles: string[]): string[] {
    if (changedFiles.length === 0) return [];
    const directlyAffected = new Set<string>();
    for (const file of changedFiles) {
      for (const modName of this.getModulesOwningFile(file)) {
        directlyAffected.add(modName);
      }
    }
    if (directlyAffected.size === 0) {
      // An unrelated source file is not a graph dependency. Shared semantic
      // files are indexed by their provider/controller/schema/owned paths above;
      // unknown files therefore remain outside the module closure.
      return [];
    }

    const affected = new Set(directlyAffected);
    const queue = Array.from(directlyAffected);
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (!current) continue;
      const dependents = this.dependents.get(current);
      if (dependents) {
        for (const dep of dependents) {
          if (!affected.has(dep)) {
            affected.add(dep);
            queue.push(dep);
          }
        }
      }
    }
    return Array.from(this.moduleMap.keys()).filter((name) => affected.has(name));
  }

  getDirectImports(moduleName: string): string[] {
    return Array.from(this.imports.get(moduleName) ?? []);
  }

  getDirectDependents(moduleName: string): string[] {
    return Array.from(this.dependents.get(moduleName) ?? []);
  }
}

function findAffectedModules(
  _previous: ModuleNode[],
  current: ModuleNode[],
  changedFiles: string[],
  ownedFilesByModule?: ReadonlyMap<string, readonly string[]>,
): string[] {
  const depGraph = new ModuleDependencyGraph(current, ownedFilesByModule);
  return depGraph.getAffectedModules(changedFiles);
}
