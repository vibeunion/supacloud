import { createHash } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { analyzeProject } from "./analyze";
import { lintAotDependencyCompatibility } from "./aot-compat-lint";
import { validateClientSchemaBoundaries } from "./client-schema-boundaries";
import { mergeLoweredFabricsIntoOptions } from "./config";
import { compileDataCatalog, type DataCatalogDocument } from "./data-catalog";
import { resolveAotGovernanceProfile, resolveEffectiveAotGovernanceProfile } from "./config";
import { assertDatabaseGovernance, checkDatabaseGovernance } from "./database-governance";
import { runDeepGovernanceChecks } from "./deep-governance";
import { resolveDefaultAspects } from "./default-aspects";
import { collectDeprecationDiagnostics } from "./deprecations";
import { applyDiagnosticSuppressions, graphHasDiagnosticSuppressions } from "./diagnostic-suppressions";
import { canonical, digest } from "./delivery-files";
import { blocksStaticCompilation } from "./di-resolution";
import { validateEffectPolicies, validateJobPolicies } from "./effect-governance";
import { renderApplication, writeFileIfChanged, writeRenderedApplication } from "./generate";
import type { GraphqlArtifacts } from "./graphql";
import { applyCompileTimeCacheProfiles } from "./infra-governance";
import { ensureCompilerEnvCache } from "./incremental";
import { collectEffectiveContractSpecs, renderContractsModule, validateContractsAgainstGraph } from "./contract-codegen";
import { renderPiiRedactorsModule } from "./pii-codegen";
import { retainTypeServers } from "./program";
import { validateRouteContracts } from "./route-contracts";
import { inspectAotCoverage, type StaticRouteSchemaSkipReason } from "./route-schema-aot";
import { scanGeneratedArtifacts, scanProductionSource } from "./type-safety";
import type {
  ApplicationGraph,
  CheckProjectResult,
  CompileOptions,
  CompilerStageCache,
  CompileResult,
  DependencyGraphCache,
  Diagnostic,
} from "./types";
import { COMPILER_DIAGNOSTIC_CODES, validateGraph } from "./validate";

function cloneDiagnostics(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return diagnostics.map((diagnostic) => ({
    ...diagnostic,
    ...(diagnostic.evidence
      ? { evidence: diagnostic.evidence.map((entry) => ({ ...entry, ...(entry.candidates ? { candidates: [...entry.candidates] } : {}) })) }
      : {}),
  }));
}

function ensureStageCache(cache: DependencyGraphCache | undefined): CompilerStageCache | undefined {
  if (!cache) return undefined;
  if (!cache.stageCache) {
    cache.stageCache = {};
  }
  return cache.stageCache;
}

function aotFallbackSuggestion(reason: StaticRouteSchemaSkipReason, boundary: string): string {
  switch (reason) {
    case "codec-or-transform":
      return boundary === "params" || boundary === "query" || boundary === "headers" || boundary === "cookie"
        ? `Replace runtime TypeBox Codec/Transform callbacks on "${boundary}" with statically compilable @supacloud/host HTTP coercion primitives (t.Numeric, t.IntegerString, t.BooleanString, t.ArrayString, t.ObjectString, t.NumericEnum).`
        : `Replace runtime TypeBox Codec/Transform/File schemas on "${boundary}" with a pure JSON-Schema-representable TypeBox / @supacloud/host schema and perform value transformation inside the domain handler/command.`;
    case "dynamic-expression":
      return `Export the schema as a top-level const composed of static TypeBox (Type.*) or @supacloud/host (t.*) builders without runtime function calls or computed properties.`;
    case "unresolved-reference":
      return `Import the schema symbol directly from a TypeScript module inside the project or generated models.schema.ts so the compiler can analyze its declaration.`;
    case "unsupported-json-schema":
      return `Avoid cyclic recursive $ref, oneOf, patternProperties, or dependentSchemas when targeting static AOT validators/serializers; use flat Type.Union / Type.Object / Type.Record / Type.Tuple contracts instead.`;
    case "opaque":
      return `Replace Type.Any() / Type.Unknown() with a concrete Type.Object(...) contract, or mark domain body/response ownership explicitly.`;
  }
}

function collectAotFallbackDiagnostics(
  graph: ApplicationGraph,
  options: CompileOptions,
  catalog: DataCatalogDocument | undefined,
): Diagnostic[] {
  const enforceCodecOnBunNative = true;
  const reportFallbacks = options.warnOnAotFallback === true || options.requireStaticAot === true;
  const fallbackSeverity: "error" | "warn" = options.requireStaticAot === true ? "error" : "warn";
  const codecMeta = COMPILER_DIAGNOSTIC_CODES["aot-codec-unsupported"];
  const fallbackMeta = COMPILER_DIAGNOSTIC_CODES["aot-schema-fallback"];
  const coverage = inspectAotCoverage(graph, catalog ? { catalog } : {});
  const out: Diagnostic[] = [];
  for (const routeEntry of coverage.routes) {
    if (routeEntry.fallbacks.length === 0) continue;
    const mod = graph.modules.find((m) => m.name === routeEntry.module);
    const ctrl = mod?.controllers.find((c) => c.className === routeEntry.controller);
    const file = ctrl?.file ?? mod?.file;
    for (const fb of routeEntry.fallbacks) {
      const suggestion = aotFallbackSuggestion(fb.reason, fb.boundary);
      if (enforceCodecOnBunNative && fb.reason === "codec-or-transform") {
        out.push({
          severity: "error",
          code: "aot-codec-unsupported",
          message: `Route ${routeEntry.method} ${routeEntry.path} (${routeEntry.controller}.${routeEntry.handler}) schema "${fb.symbol}" on "${fb.boundary}" uses a runtime TypeBox Codec/Transform unsupported by the bun-native host.`,
          suggestion,
          ...(file ? { file } : {}),
          ...(codecMeta ? { errorCode: codecMeta.code, docsUrl: codecMeta.docsUrl } : {}),
        });
      }
      if (reportFallbacks) {
        out.push({
          severity: fallbackSeverity,
          code: "aot-schema-fallback",
          message: `Route ${routeEntry.method} ${routeEntry.path} (${routeEntry.controller}.${routeEntry.handler}) schema "${fb.symbol}" on "${fb.boundary}" fell back from static AOT (${fb.reason}).`,
          suggestion,
          ...(file ? { file } : {}),
          ...(fallbackMeta ? { errorCode: fallbackMeta.code, docsUrl: fallbackMeta.docsUrl } : {}),
        });
      }
    }
  }
  for (const jobEntry of coverage.jobs) {
    if (jobEntry.fallbacks.length === 0) continue;
    const mod = graph.modules.find((m) => m.name === jobEntry.module);
    const file = mod?.file;
    for (const fb of jobEntry.fallbacks) {
      const suggestion = aotFallbackSuggestion(fb.reason, fb.boundary);
      if (enforceCodecOnBunNative && fb.reason === "codec-or-transform") {
        out.push({
          severity: "error",
          code: "aot-codec-unsupported",
          message: `Job ${jobEntry.job} (${jobEntry.className}) schema "${fb.symbol}" on "${fb.boundary}" uses a runtime TypeBox Codec/Transform unsupported by the bun-native host.`,
          suggestion,
          ...(file ? { file } : {}),
          ...(codecMeta ? { errorCode: codecMeta.code, docsUrl: codecMeta.docsUrl } : {}),
        });
      }
      if (reportFallbacks) {
        out.push({
          severity: fallbackSeverity,
          code: "aot-schema-fallback",
          message: `Job ${jobEntry.job} (${jobEntry.className}) schema "${fb.symbol}" on "${fb.boundary}" fell back from static AOT (${fb.reason}).`,
          suggestion,
          ...(file ? { file } : {}),
          ...(fallbackMeta ? { errorCode: fallbackMeta.code, docsUrl: fallbackMeta.docsUrl } : {}),
        });
      }
    }
  }
  return out;
}

function withDefaultGovernance(options: CompileOptions): CompileOptions {
  let aotOverrides: Partial<CompileOptions> = {};
  const effectiveAotProfile = resolveEffectiveAotGovernanceProfile(options);
  if (effectiveAotProfile !== undefined) {
    const aotDefaults = resolveAotGovernanceProfile(effectiveAotProfile);
    if (effectiveAotProfile === "strict") {
      for (const invariantKey of [
        "requireStaticAot",
        "warnOnAotFallback",
        "omitRuntimeSchemas",
        "generateRouteValidators",
        "generateRouteDecoders",
        "generateResponseSerializers",
      ] as const) {
        if (options[invariantKey] === false) {
          throw new Error(`aotProfile "strict" (publishAot: true) forbids weakening static AOT invariant "${invariantKey}: false".`);
        }
      }
      if (options.pureAot === false) {
        throw new Error(`aotProfile "strict" (publishAot: true) forbids disabling "pureAot: false".`);
      }
    }
    if (effectiveAotProfile === "aot-compatible") {
      for (const invariantKey of [
        "warnOnAotFallback",
        "omitRuntimeSchemas",
        "generateRouteValidators",
        "generateRouteDecoders",
        "generateResponseSerializers",
      ] as const) {
        if (options[invariantKey] === false) {
          throw new Error(`aotProfile "aot-compatible" (publishAot: "compatible") forbids weakening static AOT invariant "${invariantKey}: false".`);
        }
      }
    }
    if (
      (effectiveAotProfile === "compatible" || effectiveAotProfile === "aot-compatible")
      && options.pureAot === true
      && options.requireStaticAot !== true
    ) {
      throw new Error(`aotProfile "${effectiveAotProfile}" with "pureAot: true" requires "requireStaticAot: true" (or use publishAot: true / aotProfile: "strict").`);
    }
    aotOverrides = {
      warnOnAotFallback: options.warnOnAotFallback ?? aotDefaults.warnOnAotFallback,
      requireStaticAot: options.requireStaticAot ?? aotDefaults.requireStaticAot,
      omitRuntimeSchemas: options.omitRuntimeSchemas ?? aotDefaults.omitRuntimeSchemas,
      pureAot: options.pureAot ?? aotDefaults.pureAot,
      ...(aotDefaults.generateRouteValidators !== undefined && options.generateRouteValidators === undefined
        ? { generateRouteValidators: aotDefaults.generateRouteValidators } : {}),
      ...(aotDefaults.generateRouteDecoders !== undefined && options.generateRouteDecoders === undefined
        ? { generateRouteDecoders: aotDefaults.generateRouteDecoders } : {}),
      ...(aotDefaults.generateResponseSerializers !== undefined && options.generateResponseSerializers === undefined
        ? { generateResponseSerializers: aotDefaults.generateResponseSerializers } : {}),
    };
  }
  return mergeLoweredFabricsIntoOptions({
    ...options,
    ...aotOverrides,
    requireRouteContracts: options.requireRouteContracts ?? true,
    disallowControllerDirectDb: options.disallowControllerDirectDb ?? true,
    detectOrphanModules: options.detectOrphanModules ?? true,
    ...(options.commandCapabilities === undefined ? { commandCapabilities: {
      requirePersistentAdapters: true,
      permission: true,
      audit: true,
      idempotency: true,
      transaction: true,
    } } : {}),
  });
}

async function renderOptionalGraphql(options: CompileOptions): Promise<GraphqlArtifacts> {
  return options.graphql
    ? (await import("./graphql")).renderGraphql(options)
    : { diagnostics: [], files: {} };
}

async function hashDirectoryTree(
  dirPath: string,
  baseRoot: string,
  outDir: string,
  acc: Map<string, string>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = resolve(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git" || full === outDir) continue;
      await hashDirectoryTree(full, baseRoot, outDir, acc);
    } else if (entry.isFile()) {
      try {
        const bytes = typeof Bun !== "undefined" && typeof Bun.file === "function"
          ? await Bun.file(full).bytes()
          : await readFile(full);
        const rel = relative(baseRoot, full).split(sep).join("/");
        acc.set(rel, createHash("sha256").update(bytes).digest("hex"));
      } catch {
        // Ignore transient disappearance during hashing; worker verification will surface errors if missing.
      }
    }
  }
}

async function hashSingleFileIfPresent(
  filePath: string,
  baseRoot: string,
  acc: Map<string, string>,
): Promise<void> {
  try {
    const bytes = typeof Bun !== "undefined" && typeof Bun.file === "function"
      ? await Bun.file(filePath).bytes()
      : await readFile(filePath);
    const rel = relative(baseRoot, filePath).split(sep).join("/");
    acc.set(rel, createHash("sha256").update(bytes).digest("hex"));
  } catch {
    const rel = relative(baseRoot, filePath).split(sep).join("/");
    acc.set(rel, "missing");
  }
}

async function runCachedDatabaseGovernance(
  options: CompileOptions,
  rpcCapabilities: readonly string[],
  stageCache: CompilerStageCache | undefined,
): Promise<Diagnostic[]> {
  const dbGov = options.databaseGovernance;
  if (!dbGov) return [];
  // Only cache offline `mode: "check"` runs; `mode: "enforce"` reconciles against live/remote Catalog state.
  if (!stageCache || dbGov.mode !== "check") {
    return checkDatabaseGovernance(options.rootDir, dbGov, rpcCapabilities);
  }
  try {
    assertDatabaseGovernance(dbGov);
  } catch {
    return checkDatabaseGovernance(options.rootDir, dbGov, rpcCapabilities);
  }

  const dbProjectRoot = resolve(options.rootDir, dbGov.projectRoot ?? ".");
  const outDir = resolve(options.outDir);
  const fileHashes = new Map<string, string>();
  for (const dirName of ["db", "migrations", "supabase", "zenstack", "prisma", "tests"]) {
    await hashDirectoryTree(resolve(dbProjectRoot, dirName), dbProjectRoot, outDir, fileHashes);
  }
  await hashSingleFileIfPresent(resolve(dbProjectRoot, "database.sources.json"), dbProjectRoot, fileHashes);
  const moduleRel = dbGov.moduleFile ?? "db/modules.ts";
  const moduleAbs = resolve(dbProjectRoot, moduleRel);
  await hashSingleFileIfPresent(moduleAbs, dbProjectRoot, fileHashes);
  // If moduleFile lives outside `db/`, also include its transitive TS import closure (or directory tree).
  const rootAbs = resolve(options.rootDir);
  const relToAnalyzeRoot = relative(rootAbs, moduleAbs).split(sep).join("/");
  if (!relToAnalyzeRoot.startsWith("..") && options.cache?.fileImportsByFile?.has(relToAnalyzeRoot)) {
    const visited = new Set<string>();
    const queue = [relToAnalyzeRoot];
    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const h = options.cache.fileHashes.get(current);
      if (h) fileHashes.set(`ts:${current}`, h);
      const impEntry = options.cache.fileImportsByFile.get(current);
      for (const next of impEntry?.imports ?? []) {
        if (!visited.has(next)) queue.push(next);
      }
    }
  } else if (!moduleRel.startsWith("db/")) {
    await hashDirectoryTree(dirname(moduleAbs), dbProjectRoot, outDir, fileHashes);
  }

  if (dbGov.rpcBoundary) {
    for (const rpcFile of [dbGov.rpcBoundary.registry, dbGov.rpcBoundary.catalog]) {
      if (rpcFile) {
        await hashSingleFileIfPresent(resolve(dbProjectRoot, rpcFile), dbProjectRoot, fileHashes);
      }
    }
  }
  await hashSingleFileIfPresent(resolve(dbProjectRoot, "package.json"), dbProjectRoot, fileHashes);

  const sortedEntries = [...fileHashes.entries()].sort(([a], [b]) => a.localeCompare(b));
  const inputHash = digest(canonical({
    config: dbGov,
    rpcCapabilities: [...rpcCapabilities].sort(),
    files: sortedEntries,
  }));
  if (stageCache.databaseGovernance?.inputHash === inputHash) {
    return cloneDiagnostics(stageCache.databaseGovernance.diagnostics);
  }
  const diagnostics = await checkDatabaseGovernance(options.rootDir, dbGov, rpcCapabilities);
  stageCache.databaseGovernance = {
    inputHash,
    diagnostics: cloneDiagnostics(diagnostics),
  };
  return cloneDiagnostics(diagnostics);
}

interface LoadedZModelCatalog {
  readonly catalog?: DataCatalogDocument;
  readonly zmodelSource?: string;
  readonly catalogHash?: string;
  readonly reused?: boolean;
  readonly diagnostics: Diagnostic[];
}

async function loadCatalogFromZModel(
  options: CompileOptions,
  stageCache: CompilerStageCache | undefined,
): Promise<LoadedZModelCatalog> {
  if (!options.zmodel) return { diagnostics: [] };
  const projectRoot = dirname(options.outDir) === options.rootDir ? options.rootDir : dirname(options.rootDir);
  const candidate = isAbsolute(options.zmodel)
    ? options.zmodel
    : resolve(projectRoot, options.zmodel);
  try {
    const source = await readFile(candidate, "utf8");
    const relPath = relative(projectRoot, candidate).replaceAll("\\", "/") || "schema.zmodel";
    const normalizedSchemaPath = relPath.startsWith("..") ? "schema.zmodel" : relPath;
    const inputHash = createHash("sha256")
      .update(JSON.stringify({ candidate, schemaPath: normalizedSchemaPath, source }))
      .digest("hex");
    if (stageCache?.zmodel?.inputHash === inputHash) {
      return {
        ...(stageCache.zmodel.catalog === undefined ? {} : { catalog: stageCache.zmodel.catalog }),
        ...(stageCache.zmodel.zmodelSource === undefined ? {} : { zmodelSource: stageCache.zmodel.zmodelSource }),
        catalogHash: stageCache.zmodel.catalogHash,
        reused: true,
        diagnostics: cloneDiagnostics(stageCache.zmodel.diagnostics),
      };
    }
    const catalog = await compileDataCatalog({
      source,
      schemaPath: normalizedSchemaPath,
      restExecution: "postrust",
      emitRestTypes: true,
    });
    const catalogHash = digest(canonical(catalog));
    if (stageCache) {
      stageCache.zmodel = {
        inputHash,
        catalogHash,
        catalog,
        zmodelSource: source,
        diagnostics: [],
      };
    }
    return { catalog, zmodelSource: source, catalogHash, reused: false, diagnostics: [] };
  } catch (error) {
    if (stageCache) {
      delete stageCache.zmodel;
    }
    return {
      reused: false,
      diagnostics: [{
        severity: "error",
        code: "zmodel-catalog-error",
        message: error instanceof Error ? error.message : String(error),
        file: options.zmodel,
      }],
    };
  }
}

/**
 * Complete compilation pipeline: AST analysis -> validation -> generate static factory code and manifest.
 * Errors preserve the last working artifacts unless writeOnError is explicitly enabled.
 */
export async function compileProject(options: CompileOptions): Promise<CompileResult> {
  return retainTypeServers(() => compileProjectNow(options));
}

async function readGraphSourceFilesForSuppressions(rootDir: string, outDir: string): Promise<Array<{ file: string; content: string }>> {
  const skipDirs = new Set(["node_modules", ".git", "dist", resolve(outDir)]);
  const out: Array<{ file: string; content: string }> = [];
  const walk = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name) && !skipDirs.has(resolve(full))) await walk(full);
        continue;
      }
      if (!entry.isFile() || !/\.(?:ts|mts|cts|tsx)$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
      const rel = relative(rootDir, full).split(sep).join("/");
      const content = await readFile(full, "utf8").catch(() => "");
      out.push({ file: rel, content });
    }
  };
  await walk(rootDir);
  return out;
}

async function compileProjectNow(options: CompileOptions): Promise<CompileResult> {
  options = withDefaultGovernance(options);
  ensureCompilerEnvCache(options.cache);
  const stageCache = ensureStageCache(options.cache);
  const rawGraph = await analyzeProject(options.rootDir, options.include, options.cache, options.changedPaths, options.effect, options.outDir);
  const woven = await resolveDefaultAspects(rawGraph, options.defaultAspects, options.rootDir, options.aspectPolicies, options.aspectRules, {
    ...(options.strictExplicitAspectOrder !== undefined ? { strictExplicitAspectOrder: options.strictExplicitAspectOrder } : {}),
    ...(options.contracts !== undefined ? { contracts: options.contracts } : {}),
  });
  const graph = woven.graph;
  const effectiveContracts = collectEffectiveContractSpecs(graph, options.contracts);
  const aspectErrors = cloneDiagnostics(woven.diagnostics.filter((d) => d.severity === "error"));
  const aspectWarnings = cloneDiagnostics(woven.diagnostics.filter((d) => d.severity !== "error"));
  const diagnostics: Diagnostic[] = [
    ...cloneDiagnostics(graph.diagnostics ?? []),
    ...aspectErrors,
    ...validateGraph(graph, options),
    ...validateClientSchemaBoundaries(graph, options),
    ...validateEffectPolicies(graph, options.effect),
    ...validateJobPolicies(graph),
  ];
  const databaseDiagnostics = await runCachedDatabaseGovernance(
    options,
    Object.keys(options.commandCapabilities?.rpc ?? {}),
    stageCache,
  );
  diagnostics.push(...databaseDiagnostics);
  const catalogWarningsPolicy = options.databaseGovernance?.catalogWarnings;
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity !== "warn") continue;
    const isCatalogWarning = diagnostic.code.startsWith("database-catalog-");
    if (isCatalogWarning && catalogWarningsPolicy === "error") {
      diagnostic.severity = "error";
      continue;
    }
    if (options.strict) {
      // Ownership assistance is intentionally a migration warning; catalog drift
      // warnings stay non-blocking when catalogWarnings: "warn" is configured.
      if (diagnostic.code !== "database-operation-ownership"
        && !(isCatalogWarning && catalogWarningsPolicy === "warn")) {
        diagnostic.severity = "error";
      }
    }
  }
  // Catalog drift warnings must not block artifact generation; only error-severity
  // database governance findings do.
  if (databaseDiagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return { diagnostics, graph, written: [] };
  }
  const hasSuppressions = graphHasDiagnosticSuppressions(graph);
  const suppressionSourceFiles = hasSuppressions
    ? await readGraphSourceFilesForSuppressions(options.rootDir, options.outDir)
    : undefined;
  if (diagnostics.some(blocksStaticCompilation)) {
    if (hasSuppressions) {
      const earlyFiltered = await applyDiagnosticSuppressions({
        graph,
        diagnostics,
        ...(suppressionSourceFiles ? { sourceFiles: suppressionSourceFiles } : {}),
        strict: options.strict === true,
        emitStaleWarnings: false,
      });
      if (earlyFiltered.some(blocksStaticCompilation)) {
        return { diagnostics: earlyFiltered, graph, written: [] };
      }
    } else {
      return { diagnostics, graph, written: [] };
    }
  }
  const typeSafety = resolveTypeSafety(options);
  const graphql = await renderOptionalGraphql(options);
  if (graphql.contract) graph.graphql = graphql.contract;
  diagnostics.push(...graphql.diagnostics);
  if (options.requireRouteContracts) diagnostics.push(...validateRouteContracts(graph));
  const zmodelLoaded = await loadCatalogFromZModel(options, stageCache);
  diagnostics.push(...zmodelLoaded.diagnostics);
  if (zmodelLoaded.diagnostics.length > 0) {
    return { diagnostics, graph, written: [] };
  }
  const deepDiagnostics = cloneDiagnostics([
    ...aspectWarnings,
    ...(await runDeepGovernanceChecks({
      graph,
      options,
      ...(zmodelLoaded.catalog === undefined ? {} : { catalog: zmodelLoaded.catalog }),
    })),
  ]);
  if (options.governance === "enterprise") {
    for (const diagnostic of deepDiagnostics) {
      if (diagnostic.severity === "warn") diagnostic.severity = "error";
    }
  }
  diagnostics.push(...deepDiagnostics);
  diagnostics.push(...collectAotFallbackDiagnostics(graph, options, zmodelLoaded.catalog));
  diagnostics.push(...(await lintAotDependencyCompatibility({ graph, options })));
  diagnostics.push(...collectDeprecationDiagnostics(graph, {
    ...(options.strictDeprecations === undefined ? {} : { strictDeprecations: options.strictDeprecations }),
    compileOptions: options,
  }));
  const emitGraph = applyCompileTimeCacheProfiles(
    graph,
    options.cacheGovernance?.profiles,
    options.cacheGovernance?.tagDependencies,
  );
  const rendered = renderApplication(emitGraph, {
    ...options,
    ...(effectiveContracts.length > 0 ? { contracts: effectiveContracts } : {}),
    ...(stageCache === undefined ? {} : { stageCache }),
    ...(zmodelLoaded.catalog === undefined ? {} : { catalog: zmodelLoaded.catalog }),
    ...(zmodelLoaded.zmodelSource === undefined ? {} : { zmodelSource: zmodelLoaded.zmodelSource }),
    ...(zmodelLoaded.catalogHash === undefined ? {} : { catalogHash: zmodelLoaded.catalogHash }),
    ...(zmodelLoaded.reused === undefined ? {} : { zmodelCatalogReused: zmodelLoaded.reused }),
  });
  if (options.piiRedactors && options.piiRedactors.length > 0) {
    diagnostics.push(...renderPiiRedactorsModule(options.piiRedactors).diagnostics);
  }
  if (effectiveContracts.length > 0) {
    diagnostics.push(...renderContractsModule(effectiveContracts).diagnostics);
    diagnostics.push(...validateContractsAgainstGraph(effectiveContracts, graph));
  }
  diagnostics.push(...(await scanProductionSource({
    ...options,
    ...typeSafety,
  })));
  diagnostics.push(...(await scanGeneratedArtifacts({
      "application.ts": rendered.applicationCode,
      "validators.ts": rendered.validatorsCode,
      "client.ts": rendered.clientCode,
      "webmcp.ts": rendered.webMcpCode,
      "openapi.ts": rendered.openApiCode,
      "llms.txt": rendered.llmsTxt,
      ".well-known/model-context.json": rendered.modelContextManifestJson,
      "permissions.ts": rendered.permissionsCode,
      "permissions.manifest.json": rendered.permissionsManifestJson,
      "health.ts": rendered.healthCode,
      "pii.ts": rendered.piiCode,
      "contracts.ts": rendered.contractsCode,
      "storage-buckets.ts": rendered.storageBucketsCode,
      "image-presets.ts": rendered.imagePresetsCode,
      "models.schema.ts": rendered.modelsSchemaCode,
      "tx.ts": rendered.txCode,
      "env.ts": rendered.envCode,
      "client-env.ts": rendered.clientEnvCode,
      "feature-manifest.ts": rendered.featureManifestCode,
      "slices.ts": rendered.slicesCode,
      "commands.ts": rendered.commandsCode,
      "factories.ts": rendered.factoriesCode,
      "ui-catalog.ts": rendered.uiCatalogCode,
      "rls-matrix.ts": rendered.rlsMatrixCode,
      "fsm.ts": rendered.fsmCode,
      "hybrid-search.ts": rendered.hybridSearchCode,
      "dev-personas.ts": rendered.devPersonasCode,
      "cache-tags.ts": rendered.cacheTagsCode,
      "queries.ts": rendered.queryBridgeCode,
      "events.schema.ts": rendered.outboxEventsCode,
      "approvals.ts": rendered.approvalsCode,
      "api-smoke.ts": rendered.apiSmokeCode,
      "i18n.ts": rendered.i18nCode,
      "office-contracts.ts": rendered.officeContractsCode,
      "sql-mappers.ts": rendered.sqlMappersCode,
      "contracts.manifest.json": rendered.contractsManifestJson,
      "trust-axioms.manifest.json": rendered.trustAxiomsManifestJson,
      "graphql.ts": graphql.files["graphql.ts"],
    "graphql.documents.ts": graphql.files["graphql.documents.ts"],
  }, options.strict ?? false, options.cache)));
  if (hasSuppressions) {
    const filtered = await applyDiagnosticSuppressions({
      graph,
      diagnostics,
      ...(suppressionSourceFiles ? { sourceFiles: suppressionSourceFiles } : {}),
      strict: options.strict === true || options.governance === "enterprise",
    });
    diagnostics.splice(0, diagnostics.length, ...filtered);
  }
  const hasErrors = diagnostics.some((diagnostic) => diagnostic.severity === "error");
  const hasTypeErrors = diagnostics.some(({ severity, code }) =>
    severity === "error" && (code.startsWith("source-") || code === "generated-any"));
  const generatedOptions = {
    ...options,
    ...(options.cache ? { artifactHashes: options.cache.generatedHashes } : {}),
  };
  const written = !hasErrors || (options.writeOnError === true && !hasTypeErrors)
    ? await writeRenderedApplication(rendered, generatedOptions)
    : [];
  if (!hasErrors) {
    for (const [filename, content] of Object.entries(graphql.files)) {
      const path = join(options.outDir, filename);
      if (await writeFileIfChanged(path, content, options.cache?.generatedHashes)) written.push(path);
    }
  }
  const stageStats = stageCache?.lastStageStats;
  const stats = graph.cacheStats
    ? {
        cacheHit: graph.cacheStats.reanalyzedModules.length === 0,
        changedFiles: [],
        affectedModules: graph.cacheStats.reanalyzedModules,
        reanalyzedModules: graph.cacheStats.reanalyzedModules,
        reusedModules: graph.cacheStats.reusedModules,
        ...(stageStats
          ? {
              reusedStages: [...stageStats.reusedStages],
              regeneratedStages: [...stageStats.regeneratedStages],
              semanticHash: stageStats.semanticHash,
              contractStageHash: stageStats.contractStageHash,
            }
          : {}),
      }
    : undefined;
  return { diagnostics, graph, written, ...(stats ? { stats } : {}) };
}

/**
 * Check generated artifacts without writing files to disk.
 * Analyze the AST, run governance checks, and compare application.ts and app.manifest.json.
 */
export async function checkProject(options: CompileOptions): Promise<CheckProjectResult> {
  return retainTypeServers(() => checkProjectNow(options));
}

async function checkProjectNow(options: CompileOptions): Promise<CheckProjectResult> {
  options = withDefaultGovernance(options);
  ensureCompilerEnvCache(options.cache);
  const stageCache = ensureStageCache(options.cache);
  const rawGraph = await analyzeProject(options.rootDir, options.include, options.cache, options.changedPaths, options.effect, options.outDir);
  const woven = await resolveDefaultAspects(rawGraph, options.defaultAspects, options.rootDir, options.aspectPolicies, options.aspectRules, {
    ...(options.strictExplicitAspectOrder !== undefined ? { strictExplicitAspectOrder: options.strictExplicitAspectOrder } : {}),
    ...(options.contracts !== undefined ? { contracts: options.contracts } : {}),
  });
  const graph = woven.graph;
  const effectiveCheckContracts = collectEffectiveContractSpecs(graph, options.contracts);
  const aspectErrors = cloneDiagnostics(woven.diagnostics.filter((d) => d.severity === "error"));
  const aspectWarnings = cloneDiagnostics(woven.diagnostics.filter((d) => d.severity !== "error"));
  const diagnostics: Diagnostic[] = [
    ...cloneDiagnostics(graph.diagnostics ?? []),
    ...aspectErrors,
    ...validateGraph(graph, options),
    ...validateClientSchemaBoundaries(graph, options),
    ...validateEffectPolicies(graph, options.effect),
    ...validateJobPolicies(graph),
  ];
  const databaseDiagnostics = await runCachedDatabaseGovernance(
    options,
    Object.keys(options.commandCapabilities?.rpc ?? {}),
    stageCache,
  );
  diagnostics.push(...databaseDiagnostics);
  const catalogWarningsPolicy = options.databaseGovernance?.catalogWarnings;
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity !== "warn") continue;
    const isCatalogWarning = diagnostic.code.startsWith("database-catalog-");
    if (isCatalogWarning && catalogWarningsPolicy === "error") {
      diagnostic.severity = "error";
      continue;
    }
    if (options.strict) {
      // Keep operation ownership assistance and opted-out catalog drift warnings non-blocking.
      if (diagnostic.code !== "database-operation-ownership"
        && !(isCatalogWarning && catalogWarningsPolicy === "warn")) {
        diagnostic.severity = "error";
      }
    }
  }
  if (databaseDiagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return { diagnostics, graph, upToDate: false, mismatches: ["Database governance verification failed."] };
  }

  const hasCheckSuppressions = graphHasDiagnosticSuppressions(graph);
  const checkSuppressionSourceFiles = hasCheckSuppressions
    ? await readGraphSourceFilesForSuppressions(options.rootDir, options.outDir)
    : undefined;
  if (diagnostics.some(blocksStaticCompilation)) {
    if (hasCheckSuppressions) {
      const earlyFiltered = await applyDiagnosticSuppressions({
        graph,
        diagnostics,
        ...(checkSuppressionSourceFiles ? { sourceFiles: checkSuppressionSourceFiles } : {}),
        strict: options.strict === true,
        emitStaleWarnings: false,
      });
      if (earlyFiltered.some(blocksStaticCompilation)) {
        return { diagnostics: earlyFiltered, graph, upToDate: false, mismatches: ["Static DI, aspect or command boundary violations must be fixed before compilation."] };
      }
    } else {
      return { diagnostics, graph, upToDate: false, mismatches: ["Static DI, aspect or command boundary violations must be fixed before compilation."] };
    }
  }
  const typeSafety = resolveTypeSafety(options);
  const graphql = await renderOptionalGraphql(options);
  if (graphql.contract) graph.graphql = graphql.contract;
  diagnostics.push(...graphql.diagnostics);
  if (options.requireRouteContracts) diagnostics.push(...validateRouteContracts(graph));
  const zmodelCheckLoaded = await loadCatalogFromZModel(options, stageCache);
  diagnostics.push(...zmodelCheckLoaded.diagnostics);
  if (zmodelCheckLoaded.diagnostics.length > 0) {
    return { diagnostics, graph, upToDate: false, mismatches: ["ZModel catalog loading failed."] };
  }
  const deepDiagnostics = cloneDiagnostics([
    ...aspectWarnings,
    ...(await runDeepGovernanceChecks({
      graph,
      options,
      ...(zmodelCheckLoaded.catalog === undefined ? {} : { catalog: zmodelCheckLoaded.catalog }),
    })),
  ]);
  if (options.governance === "enterprise") {
    for (const diagnostic of deepDiagnostics) {
      if (diagnostic.severity === "warn") diagnostic.severity = "error";
    }
  }
  diagnostics.push(...deepDiagnostics);
  diagnostics.push(...collectAotFallbackDiagnostics(graph, options, zmodelCheckLoaded.catalog));
  diagnostics.push(...(await lintAotDependencyCompatibility({ graph, options })));
  diagnostics.push(...collectDeprecationDiagnostics(graph, {
    ...(options.strictDeprecations === undefined ? {} : { strictDeprecations: options.strictDeprecations }),
    compileOptions: options,
  }));
  const rendered = renderApplication(graph, {
    ...options,
    ...(effectiveCheckContracts.length > 0 ? { contracts: effectiveCheckContracts } : {}),
    ...(stageCache === undefined ? {} : { stageCache }),
    ...(zmodelCheckLoaded.catalog === undefined ? {} : { catalog: zmodelCheckLoaded.catalog }),
    ...(zmodelCheckLoaded.zmodelSource === undefined ? {} : { zmodelSource: zmodelCheckLoaded.zmodelSource }),
    ...(zmodelCheckLoaded.catalogHash === undefined ? {} : { catalogHash: zmodelCheckLoaded.catalogHash }),
    ...(zmodelCheckLoaded.reused === undefined ? {} : { zmodelCatalogReused: zmodelCheckLoaded.reused }),
  });
  if (options.piiRedactors && options.piiRedactors.length > 0) {
    diagnostics.push(...renderPiiRedactorsModule(options.piiRedactors).diagnostics);
  }
  if (effectiveCheckContracts.length > 0) {
    diagnostics.push(...renderContractsModule(effectiveCheckContracts).diagnostics);
    diagnostics.push(...validateContractsAgainstGraph(effectiveCheckContracts, graph));
  }
  diagnostics.push(...(await scanProductionSource({
    ...options,
    ...typeSafety,
  })));
  diagnostics.push(...(await scanGeneratedArtifacts({
      "application.ts": rendered.applicationCode,
      "validators.ts": rendered.validatorsCode,
      "client.ts": rendered.clientCode,
      "webmcp.ts": rendered.webMcpCode,
      "openapi.ts": rendered.openApiCode,
      "llms.txt": rendered.llmsTxt,
      ".well-known/model-context.json": rendered.modelContextManifestJson,
      "permissions.ts": rendered.permissionsCode,
      "permissions.manifest.json": rendered.permissionsManifestJson,
      "health.ts": rendered.healthCode,
      "pii.ts": rendered.piiCode,
      "contracts.ts": rendered.contractsCode,
      "storage-buckets.ts": rendered.storageBucketsCode,
      "image-presets.ts": rendered.imagePresetsCode,
      "models.schema.ts": rendered.modelsSchemaCode,
      "tx.ts": rendered.txCode,
      "env.ts": rendered.envCode,
      "client-env.ts": rendered.clientEnvCode,
      "feature-manifest.ts": rendered.featureManifestCode,
      "slices.ts": rendered.slicesCode,
      "commands.ts": rendered.commandsCode,
      "factories.ts": rendered.factoriesCode,
      "ui-catalog.ts": rendered.uiCatalogCode,
      "rls-matrix.ts": rendered.rlsMatrixCode,
      "fsm.ts": rendered.fsmCode,
      "hybrid-search.ts": rendered.hybridSearchCode,
      "dev-personas.ts": rendered.devPersonasCode,
      "cache-tags.ts": rendered.cacheTagsCode,
      "queries.ts": rendered.queryBridgeCode,
      "events.schema.ts": rendered.outboxEventsCode,
      "approvals.ts": rendered.approvalsCode,
      "api-smoke.ts": rendered.apiSmokeCode,
      "i18n.ts": rendered.i18nCode,
      "office-contracts.ts": rendered.officeContractsCode,
      "sql-mappers.ts": rendered.sqlMappersCode,
      "contracts.manifest.json": rendered.contractsManifestJson,
      "trust-axioms.manifest.json": rendered.trustAxiomsManifestJson,
      "graphql.ts": graphql.files["graphql.ts"],
    "graphql.documents.ts": graphql.files["graphql.documents.ts"],
  }, options.strict ?? false, options.cache)));

  if (hasCheckSuppressions) {
    const filtered = await applyDiagnosticSuppressions({
      graph,
      diagnostics,
      ...(checkSuppressionSourceFiles ? { sourceFiles: checkSuppressionSourceFiles } : {}),
      strict: options.strict === true || options.governance === "enterprise",
    });
    diagnostics.splice(0, diagnostics.length, ...filtered);
  }

  const expectedFiles: Record<string, string> = {
    ...graphql.files,
    "application.ts": rendered.applicationCode,
    "app.manifest.json": rendered.manifestJson,
    "contracts.manifest.json": rendered.contractsManifestJson,
  };
  if (rendered.trustAxiomsManifestJson) {
    expectedFiles["trust-axioms.manifest.json"] = rendered.trustAxiomsManifestJson;
  }
  if (rendered.validatorsCode) {
    expectedFiles["validators.ts"] = rendered.validatorsCode;
  }
  if (rendered.clientCode) {
    expectedFiles["client.ts"] = rendered.clientCode;
  }
  if (rendered.webMcpCode) {
    expectedFiles["webmcp.ts"] = rendered.webMcpCode;
  }
  if (rendered.openApiCode) {
    expectedFiles["openapi.ts"] = rendered.openApiCode;
  }
  if (rendered.llmsTxt) {
    expectedFiles["llms.txt"] = rendered.llmsTxt;
  }
  if (rendered.modelContextManifestJson) {
    expectedFiles[".well-known/model-context.json"] = rendered.modelContextManifestJson;
  }
  if (rendered.permissionsCode) {
    expectedFiles["permissions.ts"] = rendered.permissionsCode;
  }
  if (rendered.permissionsManifestJson) {
    expectedFiles["permissions.manifest.json"] = rendered.permissionsManifestJson;
  }
  if (rendered.healthCode) {
    expectedFiles["health.ts"] = rendered.healthCode;
  }
  if (rendered.piiCode) {
    expectedFiles["pii.ts"] = rendered.piiCode;
  }
  if (rendered.contractsCode) {
    expectedFiles["contracts.ts"] = rendered.contractsCode;
  }
  if (rendered.storageBucketsCode) {
    expectedFiles["storage-buckets.ts"] = rendered.storageBucketsCode;
  }
  if (rendered.imagePresetsCode) {
    expectedFiles["image-presets.ts"] = rendered.imagePresetsCode;
  }
  if (rendered.modelsSchemaCode) {
    expectedFiles["models.schema.ts"] = rendered.modelsSchemaCode;
  }
  if (rendered.txCode) {
    expectedFiles["tx.ts"] = rendered.txCode;
  }
  if (rendered.envCode) {
    expectedFiles["env.ts"] = rendered.envCode;
  }
  if (rendered.clientEnvCode) {
    expectedFiles["client-env.ts"] = rendered.clientEnvCode;
  }
  if (rendered.viteEnvDtsCode) {
    expectedFiles["vite-env.d.ts"] = rendered.viteEnvDtsCode;
  }
  if (rendered.featureManifestCode) {
    expectedFiles["feature-manifest.ts"] = rendered.featureManifestCode;
  }
  if (rendered.slicesCode) {
    expectedFiles["slices.ts"] = rendered.slicesCode;
  }
  if (rendered.commandsCode) {
    expectedFiles["commands.ts"] = rendered.commandsCode;
  }
  if (rendered.factoriesCode) {
    expectedFiles["factories.ts"] = rendered.factoriesCode;
  }
  if (rendered.uiCatalogCode) {
    expectedFiles["ui-catalog.ts"] = rendered.uiCatalogCode;
  }
  if (rendered.rlsMatrixCode) {
    expectedFiles["rls-matrix.ts"] = rendered.rlsMatrixCode;
  }
  if (rendered.fsmCode) {
    expectedFiles["fsm.ts"] = rendered.fsmCode;
  }
  if (rendered.hybridSearchCode) {
    expectedFiles["hybrid-search.ts"] = rendered.hybridSearchCode;
  }
  if (rendered.devPersonasCode) {
    expectedFiles["dev-personas.ts"] = rendered.devPersonasCode;
  }
  if (rendered.cacheTagsCode) {
    expectedFiles["cache-tags.ts"] = rendered.cacheTagsCode;
  }
  if (rendered.queryBridgeCode) {
    expectedFiles["queries.ts"] = rendered.queryBridgeCode;
  }
  if (rendered.outboxEventsCode) {
    expectedFiles["events.schema.ts"] = rendered.outboxEventsCode;
  }
  if (rendered.approvalsCode) {
    expectedFiles["approvals.ts"] = rendered.approvalsCode;
  }
  if (rendered.apiSmokeCode) {
    expectedFiles["api-smoke.ts"] = rendered.apiSmokeCode;
  }
  if (rendered.i18nCode) {
    expectedFiles["i18n.ts"] = rendered.i18nCode;
  }
  if (rendered.officeContractsCode) {
    expectedFiles["office-contracts.ts"] = rendered.officeContractsCode;
  }
  if (rendered.sqlMappersCode) {
    expectedFiles["sql-mappers.ts"] = rendered.sqlMappersCode;
  }

  const mismatchResults = await Promise.all(
    Object.entries(expectedFiles).map(async ([filename, expectedContent]) => {
      const diskPath = join(options.outDir, filename);
      try {
        await access(diskPath);
        const diskContent = typeof Bun !== "undefined" && typeof Bun.file === "function"
          ? await Bun.file(diskPath).text()
          : await readFile(diskPath, "utf8");
        if (diskContent !== expectedContent) {
          return `${filename}: disk artifact differs from current compiler output`;
        }
      } catch {
        return `${filename}: generated artifact is missing from disk`;
      }
      return undefined;
    }),
  );
  const mismatches = mismatchResults.filter((item): item is string => item !== undefined);
  if (rendered.aiDigestMarkdown !== undefined) {
    const projectRoot = dirname(options.outDir) === options.rootDir ? options.rootDir : dirname(options.rootDir);
    const digestPath = join(projectRoot, ".supacloud", "ai-digest.md");
    try {
      await access(digestPath);
      const diskDigest = typeof Bun !== "undefined" && typeof Bun.file === "function"
        ? await Bun.file(digestPath).text()
        : await readFile(digestPath, "utf8");
      if (diskDigest !== rendered.aiDigestMarkdown) {
        mismatches.push(".supacloud/ai-digest.md: disk artifact differs from current compiler output");
      }
    } catch {
      mismatches.push(".supacloud/ai-digest.md: generated artifact is missing from disk");
    }
  }
  if (rendered.aspectIntrospectionJson !== undefined) {
    const projectRoot = dirname(options.outDir) === options.rootDir ? options.rootDir : dirname(options.rootDir);
    const introspectionPath = join(projectRoot, ".supacloud", "aspects.introspection.json");
    try {
      await access(introspectionPath);
      const diskIntrospection = typeof Bun !== "undefined" && typeof Bun.file === "function"
        ? await Bun.file(introspectionPath).text()
        : await readFile(introspectionPath, "utf8");
      if (diskIntrospection !== rendered.aspectIntrospectionJson) {
        mismatches.push(".supacloud/aspects.introspection.json: disk artifact differs from current compiler output");
      }
    } catch {
      mismatches.push(".supacloud/aspects.introspection.json: generated artifact is missing from disk");
    }
  }

  return {
    upToDate: mismatches.length === 0,
    mismatches,
    diagnostics,
    graph,
  };
}

function resolveTypeSafety(options: CompileOptions): NonNullable<CompileOptions["typeSafety"]> {
  return {
    ...(options.typeSafety?.exclude ? { exclude: options.typeSafety.exclude } : {}),
    ...(options.typeSafety?.allowAlternativeLibraries
      ? { allowAlternativeLibraries: options.typeSafety.allowAlternativeLibraries }
      : {}),
  };
}
