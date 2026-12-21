import { analyzeProject } from "./analyze";
import { renderApplication, writeFileIfChanged, writeRenderedApplication } from "./generate";
import type { CheckProjectResult, CompileOptions, CompileResult, Diagnostic } from "./types";
import { COMPILER_DIAGNOSTIC_CODES, validateGraph } from "./validate";
import { access, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { compileDataCatalog, type DataCatalogDocument } from "./data-catalog";
import { scanGeneratedArtifacts, scanProductionSource } from "./type-safety";
import { blocksStaticCompilation } from "./di-resolution";
import { validateRouteContracts } from "./route-contracts";
import type { GraphqlArtifacts } from "./graphql";
import { validateClientSchemaBoundaries } from "./client-schema-boundaries";
import { validateEffectPolicies, validateJobPolicies } from "./effect-governance";
import { checkDatabaseGovernance } from "./database-governance";
import { renderPiiRedactorsModule } from "./pii-codegen";
import { retainTypeServers } from "./program";
import { resolveDefaultAspects } from "./default-aspects";
import { runDeepGovernanceChecks } from "./deep-governance";
import { inspectAotCoverage, type StaticRouteSchemaSkipReason } from "./route-schema-aot";
import type { ApplicationGraph } from "./types";

function aotFallbackSuggestion(reason: StaticRouteSchemaSkipReason, boundary: string): string {
  switch (reason) {
    case "codec-or-transform":
      return boundary === "params" || boundary === "query" || boundary === "headers" || boundary === "cookie"
        ? `Replace runtime TypeBox Codec/Transform callbacks on "${boundary}" with statically compilable TypeBox/Elysia HTTP coercion primitives (t.Numeric, t.IntegerString, t.BooleanString, t.ArrayString, t.ObjectString, t.NumericEnum), or explicitly set hostTarget: "elysia" if runtime Elysia codecs are required.`
        : `Replace runtime TypeBox Codec/Transform/File schemas on "${boundary}" with a pure JSON-Schema-representable TypeBox schema and perform value transformation inside the domain handler/command, or explicitly set hostTarget: "elysia".`;
    case "dynamic-expression":
      return `Export the schema as a top-level const composed of static TypeBox (Type.*) or Elysia (t.*) builders without runtime function calls or computed properties.`;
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
  const effectiveHostTarget = options.hostTarget ?? "bun-native";
  const enforceCodecOnBunNative = effectiveHostTarget === "bun-native";
  const reportFallbacks = options.warnOnAotFallback === true || options.requireStaticAot === true;
  if (!enforceCodecOnBunNative && !reportFallbacks) {
    return [];
  }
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
  return {
    ...options,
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
  };
}

async function renderOptionalGraphql(options: CompileOptions): Promise<GraphqlArtifacts> {
  return options.graphql
    ? (await import("./graphql")).renderGraphql(options)
    : { diagnostics: [], files: {} };
}

async function loadCatalogFromZModel(
  options: CompileOptions,
): Promise<{ catalog?: DataCatalogDocument; zmodelSource?: string; diagnostics: Diagnostic[] }> {
  if (!options.zmodel) return { diagnostics: [] };
  const projectRoot = dirname(options.outDir) === options.rootDir ? options.rootDir : dirname(options.rootDir);
  const candidate = isAbsolute(options.zmodel)
    ? options.zmodel
    : resolve(projectRoot, options.zmodel);
  try {
    const source = await readFile(candidate, "utf8");
    const relPath = relative(projectRoot, candidate).replaceAll("\\", "/") || "schema.zmodel";
    const catalog = await compileDataCatalog({
      source,
      schemaPath: relPath.startsWith("..") ? "schema.zmodel" : relPath,
      restExecution: "postrust",
      emitRestTypes: true,
    });
    return { catalog, zmodelSource: source, diagnostics: [] };
  } catch (error) {
    return {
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

async function compileProjectNow(options: CompileOptions): Promise<CompileResult> {
  options = withDefaultGovernance(options);
  const rawGraph = await analyzeProject(options.rootDir, options.include, options.cache, options.changedPaths, options.effect);
  const woven = await resolveDefaultAspects(rawGraph, options.defaultAspects, options.rootDir);
  const graph = woven.graph;
  const aspectErrors = woven.diagnostics.filter((d) => d.severity === "error");
  const aspectWarnings = woven.diagnostics.filter((d) => d.severity !== "error");
  const diagnostics: Diagnostic[] = [
    ...(graph.diagnostics ?? []),
    ...aspectErrors,
    ...validateGraph(graph, options),
    ...validateClientSchemaBoundaries(graph, options),
    ...validateEffectPolicies(graph, options.effect),
    ...validateJobPolicies(graph),
  ];
  const databaseDiagnostics = await checkDatabaseGovernance(
    options.rootDir, options.databaseGovernance, Object.keys(options.commandCapabilities?.rpc ?? {}),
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
  if (diagnostics.some(blocksStaticCompilation)) return { diagnostics, graph, written: [] };
  const typeSafety = resolveTypeSafety(options);
  const graphql = await renderOptionalGraphql(options);
  if (graphql.contract) graph.graphql = graphql.contract;
  diagnostics.push(...graphql.diagnostics);
  if (options.requireRouteContracts) diagnostics.push(...validateRouteContracts(graph));
  const zmodelLoaded = await loadCatalogFromZModel(options);
  diagnostics.push(...zmodelLoaded.diagnostics);
  if (zmodelLoaded.diagnostics.length > 0) {
    return { diagnostics, graph, written: [] };
  }
  const deepDiagnostics = [
    ...aspectWarnings,
    ...(await runDeepGovernanceChecks({
      graph,
      options,
      ...(zmodelLoaded.catalog === undefined ? {} : { catalog: zmodelLoaded.catalog }),
    })),
  ];
  if (options.governance === "enterprise") {
    for (const diagnostic of deepDiagnostics) {
      if (diagnostic.severity === "warn") diagnostic.severity = "error";
    }
  }
  diagnostics.push(...deepDiagnostics);
  diagnostics.push(...collectAotFallbackDiagnostics(graph, options, zmodelLoaded.catalog));
  const rendered = renderApplication(graph, {
    ...options,
    ...(zmodelLoaded.catalog === undefined ? {} : { catalog: zmodelLoaded.catalog }),
    ...(zmodelLoaded.zmodelSource === undefined ? {} : { zmodelSource: zmodelLoaded.zmodelSource }),
  });
  if (options.piiRedactors && options.piiRedactors.length > 0) {
    diagnostics.push(...renderPiiRedactorsModule(options.piiRedactors).diagnostics);
  }
  if (typeSafety.scanProductionSource) {
    diagnostics.push(...(await scanProductionSource({
      ...options,
      ...typeSafety,
    })));
  }
  if (typeSafety.noAnyInGenerated) {
    diagnostics.push(...(await scanGeneratedArtifacts({
      "application.ts": rendered.applicationCode,
      "validators.ts": rendered.validatorsCode,
      "client.ts": rendered.clientCode,
      "openapi.ts": rendered.openApiCode,
      "llms.txt": rendered.llmsTxt,
      ".well-known/model-context.json": rendered.modelContextManifestJson,
      "permissions.ts": rendered.permissionsCode,
      "permissions.manifest.json": rendered.permissionsManifestJson,
      "health.ts": rendered.healthCode,
      "pii.ts": rendered.piiCode,
      "models.schema.ts": rendered.modelsSchemaCode,
      "tx.ts": rendered.txCode,
      "env.ts": rendered.envCode,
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
      "contracts.manifest.json": rendered.contractsManifestJson,
      "graphql.ts": graphql.files["graphql.ts"],
      "graphql.documents.ts": graphql.files["graphql.documents.ts"],
    }, options.strict ?? false)));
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
  const stats = graph.cacheStats
    ? {
        cacheHit: graph.cacheStats.reanalyzedModules.length === 0,
        changedFiles: [],
        affectedModules: graph.cacheStats.reanalyzedModules,
        reanalyzedModules: graph.cacheStats.reanalyzedModules,
        reusedModules: graph.cacheStats.reusedModules,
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
  const rawGraph = await analyzeProject(options.rootDir, options.include, options.cache, options.changedPaths, options.effect);
  const woven = await resolveDefaultAspects(rawGraph, options.defaultAspects, options.rootDir);
  const graph = woven.graph;
  const aspectErrors = woven.diagnostics.filter((d) => d.severity === "error");
  const aspectWarnings = woven.diagnostics.filter((d) => d.severity !== "error");
  const diagnostics: Diagnostic[] = [
    ...(graph.diagnostics ?? []),
    ...aspectErrors,
    ...validateGraph(graph, options),
    ...validateClientSchemaBoundaries(graph, options),
    ...validateEffectPolicies(graph, options.effect),
    ...validateJobPolicies(graph),
  ];
  const databaseDiagnostics = await checkDatabaseGovernance(
    options.rootDir, options.databaseGovernance, Object.keys(options.commandCapabilities?.rpc ?? {}),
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

  if (diagnostics.some(blocksStaticCompilation)) {
    return { diagnostics, graph, upToDate: false, mismatches: ["Static DI, aspect or command boundary violations must be fixed before compilation."] };
  }
  const typeSafety = resolveTypeSafety(options);
  const graphql = await renderOptionalGraphql(options);
  if (graphql.contract) graph.graphql = graphql.contract;
  diagnostics.push(...graphql.diagnostics);
  if (options.requireRouteContracts) diagnostics.push(...validateRouteContracts(graph));
  const zmodelCheckLoaded = await loadCatalogFromZModel(options);
  diagnostics.push(...zmodelCheckLoaded.diagnostics);
  if (zmodelCheckLoaded.diagnostics.length > 0) {
    return { diagnostics, graph, upToDate: false, mismatches: ["ZModel catalog loading failed."] };
  }
  const deepDiagnostics = [
    ...aspectWarnings,
    ...(await runDeepGovernanceChecks({
      graph,
      options,
      ...(zmodelCheckLoaded.catalog === undefined ? {} : { catalog: zmodelCheckLoaded.catalog }),
    })),
  ];
  if (options.governance === "enterprise") {
    for (const diagnostic of deepDiagnostics) {
      if (diagnostic.severity === "warn") diagnostic.severity = "error";
    }
  }
  diagnostics.push(...deepDiagnostics);
  diagnostics.push(...collectAotFallbackDiagnostics(graph, options, zmodelCheckLoaded.catalog));
  const rendered = renderApplication(graph, {
    ...options,
    ...(zmodelCheckLoaded.catalog === undefined ? {} : { catalog: zmodelCheckLoaded.catalog }),
    ...(zmodelCheckLoaded.zmodelSource === undefined ? {} : { zmodelSource: zmodelCheckLoaded.zmodelSource }),
  });
  if (options.piiRedactors && options.piiRedactors.length > 0) {
    diagnostics.push(...renderPiiRedactorsModule(options.piiRedactors).diagnostics);
  }
  if (typeSafety.scanProductionSource) {
    diagnostics.push(...(await scanProductionSource({
      ...options,
      ...typeSafety,
    })));
  }
  if (typeSafety.noAnyInGenerated) {
    diagnostics.push(...(await scanGeneratedArtifacts({
      "application.ts": rendered.applicationCode,
      "validators.ts": rendered.validatorsCode,
      "client.ts": rendered.clientCode,
      "openapi.ts": rendered.openApiCode,
      "llms.txt": rendered.llmsTxt,
      ".well-known/model-context.json": rendered.modelContextManifestJson,
      "permissions.ts": rendered.permissionsCode,
      "permissions.manifest.json": rendered.permissionsManifestJson,
      "health.ts": rendered.healthCode,
      "pii.ts": rendered.piiCode,
      "models.schema.ts": rendered.modelsSchemaCode,
      "tx.ts": rendered.txCode,
      "env.ts": rendered.envCode,
      "feature-manifest.ts": rendered.featureManifestCode,
      "slices.ts": rendered.slicesCode,
      "commands.ts": rendered.commandsCode,
      "factories.ts": rendered.factoriesCode,
      "ui-catalog.ts": rendered.uiCatalogCode,
      "rls-matrix.ts": rendered.rlsMatrixCode,
      "fsm.ts": rendered.fsmCode,
      "hybrid-search.ts": rendered.hybridSearchCode,
      "dev-personas.ts": rendered.devPersonasCode,
      "graphql.ts": graphql.files["graphql.ts"],
      "graphql.documents.ts": graphql.files["graphql.documents.ts"],
    }, options.strict ?? false)));
  }

  const expectedFiles: Record<string, string> = {
    ...graphql.files,
    "application.ts": rendered.applicationCode,
    "app.manifest.json": rendered.manifestJson,
    "contracts.manifest.json": rendered.contractsManifestJson,
  };
  if (rendered.validatorsCode) {
    expectedFiles["validators.ts"] = rendered.validatorsCode;
  }
  if (rendered.clientCode) {
    expectedFiles["client.ts"] = rendered.clientCode;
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
  if (rendered.modelsSchemaCode) {
    expectedFiles["models.schema.ts"] = rendered.modelsSchemaCode;
  }
  if (rendered.txCode) {
    expectedFiles["tx.ts"] = rendered.txCode;
  }
  if (rendered.envCode) {
    expectedFiles["env.ts"] = rendered.envCode;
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

  return {
    upToDate: mismatches.length === 0,
    mismatches,
    diagnostics,
    graph,
  };
}

function resolveTypeSafety(options: CompileOptions): NonNullable<CompileOptions["typeSafety"]> {
  return {
    noAnyInGenerated: true,
    scanProductionSource: true,
    ...(options.typeSafety?.exclude ? { exclude: options.typeSafety.exclude } : {}),
    ...(options.typeSafety?.allowAlternativeLibraries
      ? { allowAlternativeLibraries: options.typeSafety.allowAlternativeLibraries }
      : {}),
  };
}
