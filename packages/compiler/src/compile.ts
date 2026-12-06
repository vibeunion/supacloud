import { analyzeProject } from "./analyze";
import { renderApplication, writeFileIfChanged, writeRenderedApplication } from "./generate";
import type { CheckProjectResult, CompileOptions, CompileResult, Diagnostic } from "./types";
import { validateGraph } from "./validate";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { scanGeneratedArtifacts, scanProductionSource } from "./type-safety";
import { blocksStaticCompilation } from "./di-resolution";
import { validateRouteContracts } from "./route-contracts";
import type { GraphqlArtifacts } from "./graphql";
import { validateClientSchemaBoundaries } from "./client-schema-boundaries";
import { validateEffectPolicies, validateJobPolicies } from "./effect-governance";
import { checkDatabaseGovernance } from "./database-governance";
import { renderPiiRedactorsModule } from "./pii-codegen";
import { retainTypeServers } from "./program";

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

/**
 * Complete compilation pipeline: AST analysis -> validation -> generate static factory code and manifest.
 * Errors preserve the last working artifacts unless writeOnError is explicitly enabled.
 */
export async function compileProject(options: CompileOptions): Promise<CompileResult> {
  return retainTypeServers(() => compileProjectNow(options));
}

async function compileProjectNow(options: CompileOptions): Promise<CompileResult> {
  options = withDefaultGovernance(options);
  const graph = await analyzeProject(options.rootDir, options.include, options.cache, options.changedPaths, options.effect);
  const diagnostics: Diagnostic[] = [
    ...(graph.diagnostics ?? []),
    ...validateGraph(graph, options),
    ...validateClientSchemaBoundaries(graph, options),
    ...validateEffectPolicies(graph, options.effect),
    ...validateJobPolicies(graph),
  ];
  const databaseDiagnostics = await checkDatabaseGovernance(
    options.rootDir, options.databaseGovernance, Object.keys(options.commandCapabilities?.rpc ?? {}),
  );
  diagnostics.push(...databaseDiagnostics);
  if (options.strict) {
    for (const diagnostic of diagnostics) {
      // Ownership assistance is intentionally a migration warning: strict
      // projects may adopt declarations incrementally before switching to
      // ownership enforcement.
      if (diagnostic.severity === "warn" && diagnostic.code !== "database-operation-ownership") {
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
  const rendered = renderApplication(graph, options);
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
      "client.ts": rendered.clientCode,
      "openapi.ts": rendered.openApiCode,
      "permissions.ts": rendered.permissionsCode,
      "health.ts": rendered.healthCode,
      "pii.ts": rendered.piiCode,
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
  const graph = await analyzeProject(options.rootDir, options.include, options.cache, options.changedPaths, options.effect);
  const diagnostics: Diagnostic[] = [
    ...(graph.diagnostics ?? []),
    ...validateGraph(graph, options),
    ...validateClientSchemaBoundaries(graph, options),
    ...validateEffectPolicies(graph, options.effect),
    ...validateJobPolicies(graph),
  ];
  const databaseDiagnostics = await checkDatabaseGovernance(
    options.rootDir, options.databaseGovernance, Object.keys(options.commandCapabilities?.rpc ?? {}),
  );
  diagnostics.push(...databaseDiagnostics);
  if (options.strict) {
    for (const diagnostic of diagnostics) {
      // Keep operation ownership assistance non-blocking until enforcement is
      // explicitly enabled in databaseGovernance.ownership.
      if (diagnostic.severity === "warn" && diagnostic.code !== "database-operation-ownership") {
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
  const rendered = renderApplication(graph, options);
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
      "client.ts": rendered.clientCode,
      "openapi.ts": rendered.openApiCode,
      "permissions.ts": rendered.permissionsCode,
      "health.ts": rendered.healthCode,
      "pii.ts": rendered.piiCode,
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
  if (rendered.clientCode) {
    expectedFiles["client.ts"] = rendered.clientCode;
  }
  if (rendered.openApiCode) {
    expectedFiles["openapi.ts"] = rendered.openApiCode;
  }
  if (rendered.permissionsCode) {
    expectedFiles["permissions.ts"] = rendered.permissionsCode;
  }
  if (rendered.healthCode) {
    expectedFiles["health.ts"] = rendered.healthCode;
  }
  if (rendered.piiCode) {
    expectedFiles["pii.ts"] = rendered.piiCode;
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
