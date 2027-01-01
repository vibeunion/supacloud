import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { lintArchitectureRules, lintEnvContract, type SourceTextFile } from "./architecture-governance";
import { primeRustAstBatchAsync } from "./rust-ast-engine";
import { scanAspectImmutability, scanUnusedProjectStaticAspects } from "./aspect-immutability";
import { lintClientDataQueries } from "./client-query-lint";
import { lintClientCjsInterop } from "./client-web-governance";
import { computeApplicationCodeMetrics } from "./code-metrics";
import { lowerControllerFabricsFromGraph, lowerModuleFabricsFromGraph } from "./config";
import { parseDataCatalogDocument, type DataCatalogDocument } from "./data-catalog";
import { lintAspectUsage, lintEffectErrorExhaustiveness, lintSqlAgainstCatalog } from "./deep-diagnostics";
import { canonical } from "./delivery-files";
import { validateInfraDeepGovernance } from "./infra-governance";
import {
  validateClosedAndInternalImplementContracts,
  type InternalOnlyImplementArchitectureRule,
} from "./internal-only-implement";
import { validateInternalReferenceKindsFromSources } from "./internal-visibility";
import { validateRebacZModelCatalog } from "./rebac-governance";
import { lintLinqQueryIndexes, lintRlsIndexes, lintSplinterRules, type RlsIndexLintPolicyInput } from "./rls-index-lint";
import { lintSliceHygiene } from "./slice-hygiene";
import { extractStaticSqlQueriesFromSource } from "./sql-prepare-verify";
import type { ApplicationGraph, CompileOptions, Diagnostic } from "./types";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function cloneDiagnostics(items: readonly Diagnostic[]): Diagnostic[] {
  return items.map((item) => ({ ...item }));
}

async function collectDirectoryFiles(
  baseDir: string,
  relPrefix: string,
  skipDirNames: ReadonlySet<string>,
  extensions: RegExp,
): Promise<SourceTextFile[]> {
  if (!existsSync(baseDir)) return [];
  const out: SourceTextFile[] = [];
  const walk = async (current: string) => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirNames.has(entry.name)) await walk(full);
        continue;
      }
      if (!entry.isFile() || !extensions.test(entry.name) || entry.name.endsWith(".d.ts")) {
        continue;
      }
      const rel = relative(baseDir, full).replaceAll("\\", "/");
      const file = relPrefix ? `${relPrefix}/${rel}` : rel;
      out.push({
        file,
        content: await readFile(full, "utf8"),
      });
    }
  };
  await walk(baseDir);
  return out;
}

/**
 * Unified compiler deep-governance checks shared across `compileProject`,
 * `checkProject`, `supacloud-compiler check`, and `app check`.
 */
export async function runDeepGovernanceChecks(input: {
  readonly graph: ApplicationGraph;
  readonly options: CompileOptions;
  readonly catalog?: DataCatalogDocument;
}): Promise<Diagnostic[]> {
  const { graph, options } = input;
  const stageCache = options.cache ? (options.cache.stageCache ??= {}) : undefined;
  const projectRoot = dirname(options.rootDir);
  const outDirName = basename(options.outDir);
  const serverSkipDirs = new Set(["node_modules", ".git", "dist", outDirName]);
  const clientSkipDirs = new Set(["node_modules", ".git", "dist"]);

  const serverFiles = await collectDirectoryFiles(
    options.rootDir,
    "",
    serverSkipDirs,
    /\.(?:ts|mts|cts|tsx|svelte|vue)$/,
  );
  const serverLinqFiles = await collectDirectoryFiles(options.rootDir, "", serverSkipDirs, /\.linq$/i);
  const serverReadSqlFiles = await collectDirectoryFiles(options.rootDir, "", serverSkipDirs, /\.read\.sql$/i);
  const webSrcDir = join(projectRoot, "web", "src");
  const webFiles = webSrcDir === options.rootDir
    ? []
    : await collectDirectoryFiles(webSrcDir, "web/src", clientSkipDirs, /\.(?:ts|mts|tsx|js|jsx|svelte|vue)$/);
  const webLinqFiles = webSrcDir === options.rootDir
    ? []
    : await collectDirectoryFiles(webSrcDir, "web/src", clientSkipDirs, /\.linq$/i);
  const webReadSqlFiles = webSrcDir === options.rootDir
    ? []
    : await collectDirectoryFiles(webSrcDir, "web/src", clientSkipDirs, /\.read\.sql$/i);
  const linqFiles = [...serverLinqFiles, ...webLinqFiles];
  const readSqlFiles = [...serverReadSqlFiles, ...webReadSqlFiles];
  const inlineSelectSqlQueries = extractStaticSqlQueriesFromSource(serverFiles).filter((q) => /^\s*(?:SELECT|WITH)\b/i.test(q.sql));
  const hasTrackedReadQueries = linqFiles.length > 0 || readSqlFiles.length > 0 || inlineSelectSqlQueries.length > 0;
  const sourceFiles = [...serverFiles, ...webFiles];
  await primeRustAstBatchAsync(sourceFiles, { archSummary: true, classMetrics: true });

  const catalog = input.catalog ?? await loadCatalogIfPresent(options.outDir, projectRoot);

  const diagnostics: Diagnostic[] = [
    ...lintAspectUsage(graph),
    ...lintEffectErrorExhaustiveness(graph),
    ...validateInternalReferenceKindsFromSources(graph, serverFiles),
    ...(await scanAspectImmutability(serverFiles)),
    ...(await scanUnusedProjectStaticAspects({
      graph,
      sourceFiles: serverFiles,
      ...(options.defaultAspects ? { defaultAspects: options.defaultAspects } : {}),
      ...(options.aspectPolicies ? { aspectPolicies: options.aspectPolicies } : {}),
      ...(options.fabrics ? { fabrics: options.fabrics } : {}),
    })),
  ];

  const loweredModuleFabrics = lowerModuleFabricsFromGraph(graph);
  const loweredControllerFabrics = lowerControllerFabricsFromGraph(graph);
  const existingArchRuleIds = new Set((options.architectureRules ?? []).map((r) => r.id));
  const effectiveArchRules = [
    ...(options.architectureRules ?? []),
    ...loweredModuleFabrics.architectureRules.filter((r) => !existingArchRuleIds.has(r.id)),
    ...loweredControllerFabrics.architectureRules.filter((r) => !existingArchRuleIds.has(r.id)),
  ];
  const internalOnlyImplementRules = effectiveArchRules.filter(
    (r): r is InternalOnlyImplementArchitectureRule => r.kind === "internal-only-implement",
  );
  diagnostics.push(
    ...(await validateClosedAndInternalImplementContracts({
      graph,
      sourceFiles: serverFiles,
      rules: internalOnlyImplementRules,
    })),
  );
  if (effectiveArchRules.length > 0) {
    const codeMetricsReport = effectiveArchRules.some((r) => r.kind === "code-metrics")
      ? await computeApplicationCodeMetrics({ graph, sourceFiles: serverFiles })
      : undefined;
    diagnostics.push(...lintArchitectureRules({
      graph,
      rules: effectiveArchRules,
      sourceFiles,
      ...(catalog ? { catalog } : {}),
      ...(codeMetricsReport ? { codeMetricsReport } : {}),
    }));
  }

  if (options.envSchema) {
    const viteEnvDtsFiles: SourceTextFile[] = [];
    for (const relDts of ["web/src/vite-env.d.ts", "src/vite-env.d.ts", "vite-env.d.ts"]) {
      const absDts = join(projectRoot, relDts);
      if (existsSync(absDts)) {
        const content = await readFile(absDts, "utf8").catch(() => null);
        if (content !== null) {
          viteEnvDtsFiles.push({ file: relDts, content });
        }
      }
    }
    diagnostics.push(...lintEnvContract({
      envSchema: options.envSchema,
      sourceFiles,
      ...(viteEnvDtsFiles.length > 0 ? { viteEnvDtsFiles } : {}),
    }));
  }

  const clientInteropTargets = webFiles.length > 0
    ? webFiles
    : sourceFiles.filter((f) => /\.(?:svelte|vue)$/i.test(f.file));
  if (clientInteropTargets.length > 0) {
    diagnostics.push(...lintClientCjsInterop({ sourceFiles: clientInteropTargets }));
  }

  if (options.hygiene?.enabled) {
    diagnostics.push(...(await lintSliceHygiene({
      graph,
      sourceFiles: serverFiles,
      options: options.hygiene,
    })));
  }

  if (catalog) {
    const catalogHash = stageCache?.zmodel?.catalog === catalog
      ? stageCache.zmodel.catalogHash
      : sha256Hex(canonical(catalog));
    const sqlLintCache = stageCache ? (stageCache.sqlCatalogLintByFile ??= new Map()) : undefined;
    const activeServerFiles = new Set<string>();
    for (const src of serverFiles) {
      activeServerFiles.add(src.file);
      const contentHash = sha256Hex(src.content);
      const cached = sqlLintCache?.get(src.file);
      if (cached && cached.catalogHash === catalogHash && cached.contentHash === contentHash) {
        diagnostics.push(...cloneDiagnostics(cached.diagnostics));
        continue;
      }
      const fileDiags = lintSqlAgainstCatalog({
        sourceText: src.content,
        file: src.file,
        catalog,
      });
      sqlLintCache?.set(src.file, {
        catalogHash,
        contentHash,
        diagnostics: cloneDiagnostics(fileDiags),
      });
      diagnostics.push(...fileDiags);
    }
    if (sqlLintCache) {
      for (const key of [...sqlLintCache.keys()]) {
        if (!activeServerFiles.has(key)) sqlLintCache.delete(key);
      }
    }
  }

  let zmodelText: string | undefined;
  let relZmodel: string | undefined;
  let combinedMigrationSql = "";
  const sqlDirs = ["migrations", "supabase/migrations", "db/migrations", "db/migration-candidates", "db/policies"];
  const zmodelPath = resolveZModelPath(options.zmodel, projectRoot);
  if (zmodelPath || (hasTrackedReadQueries && catalog !== undefined)) {
    const migrationChunks: string[] = [];
    for (const relDir of sqlDirs) {
      const sqlFiles = await collectDirectoryFiles(join(projectRoot, relDir), relDir, serverSkipDirs, /\.sql$/i);
      for (const f of sqlFiles) migrationChunks.push(f.content);
    }
    combinedMigrationSql = migrationChunks.join("\n");
  }
  if (zmodelPath) {
    try {
      zmodelText = await readFile(zmodelPath, "utf8");
      relZmodel = relative(projectRoot, zmodelPath).replaceAll("\\", "/") || "schema.zmodel";
      const hasSqlDir = sqlDirs.some((relDir) => existsSync(join(projectRoot, relDir)));
      let policyRlsDeferred = false;
      const databaseSourcesPath = join(projectRoot, "database.sources.json");
      if (existsSync(databaseSourcesPath)) {
        try {
          const parsedSources = JSON.parse(await readFile(databaseSourcesPath, "utf8")) as { policyRls?: unknown };
          policyRlsDeferred = parsedSources?.policyRls === "deferred";
        } catch {
          // Invalid database.sources.json is validated by @supacloud/db check.
        }
      }
      const rlsInputHash = sha256Hex(JSON.stringify({
        relZmodel,
        zmodelText,
        hasSqlDir,
        policyRlsDeferred,
        combinedMigrationSql,
        hasCatalogModels: Boolean(catalog?.models?.length),
      }));
      if (stageCache?.rlsIndexLint?.inputHash === rlsInputHash) {
        diagnostics.push(...cloneDiagnostics(stageCache.rlsIndexLint.diagnostics));
      } else {
        let projectedPolicies: RlsIndexLintPolicyInput[] = [];
        if (!policyRlsDeferred) {
          try {
            const { emitPolicyRls } = await import("@supacloud/db/source-contracts");
            const emitted = emitPolicyRls(zmodelText, { roles: ["anon", "authenticated"] });
            projectedPolicies = [...emitted.policies];
          } catch {
            // Policy projection syntax errors are reported by source-contracts / catalog compilation.
          }
        }
        const lintInput = {
          file: relZmodel,
          zmodelText,
          ...(catalog?.models ? { models: catalog.models } : {}),
          ...(hasSqlDir && !policyRlsDeferred && projectedPolicies.length > 0 ? { policies: projectedPolicies } : {}),
          ...(combinedMigrationSql ? { indexSql: combinedMigrationSql, policySql: combinedMigrationSql } : {}),
        };
        const rlsDiagnostics = [
          ...lintRlsIndexes(lintInput),
          ...lintSplinterRules(lintInput),
        ];
        if (stageCache) {
          stageCache.rlsIndexLint = {
            inputHash: rlsInputHash,
            diagnostics: cloneDiagnostics(rlsDiagnostics),
          };
        }
        diagnostics.push(...rlsDiagnostics);
      }
      diagnostics.push(...validateRebacZModelCatalog({
        graph,
        zmodelText,
        zmodelFile: relZmodel,
      }));
    } catch {
      // Missing/unreadable zmodel is handled by loadCatalogFromZModel when explicitly configured.
    }
  }

  if (hasTrackedReadQueries && (zmodelText !== undefined || catalog !== undefined)) {
    diagnostics.push(...(await lintLinqQueryIndexes({
      ...(linqFiles.length > 0 ? { linqFiles } : {}),
      ...(readSqlFiles.length > 0 ? { readSqlFiles } : {}),
      ...(inlineSelectSqlQueries.length > 0 ? { sqlQueries: inlineSelectSqlQueries } : {}),
      ...(zmodelText !== undefined ? { zmodelText } : {}),
      ...(relZmodel !== undefined ? { zmodelFile: relZmodel } : {}),
      ...(combinedMigrationSql ? { indexSql: combinedMigrationSql } : {}),
      ...(catalog ? { catalog, models: catalog.models } : {}),
      ...(options.strict !== undefined ? { strict: options.strict } : {}),
    })));
  }

  const clientFiles = [
    ...webFiles,
    ...serverFiles.filter((src) => /\.(?:client\.(?:ts|js)|tsx|vue|svelte)$/i.test(src.file)),
  ];
  if (clientFiles.length > 0 && (zmodelText !== undefined || catalog !== undefined)) {
    const governedTables = new Set<string>();
    const catalogTables = (catalog?.models ?? []).map((m) => m.table);
    for (const mod of graph.modules) {
      if (mod.featureSpec?.database?.table) {
        governedTables.add(mod.featureSpec.database.table);
      }
      if (mod.commands.length > 0) {
        const modSlug = mod.name.toLowerCase();
        for (const table of catalogTables) {
          const lowerTable = table.toLowerCase();
          if (lowerTable === modSlug || lowerTable === `${modSlug}s` || `${lowerTable}s` === modSlug) {
            governedTables.add(table);
          }
        }
      }
    }
    diagnostics.push(...lintClientDataQueries({
      clientFiles,
      ...(catalog ? { catalog } : {}),
      ...(zmodelText !== undefined ? { zmodelText } : {}),
      governedTables: [...governedTables],
      ...(options.governance ? { governance: options.governance } : {}),
    }));
  }

  diagnostics.push(...validateInfraDeepGovernance({
    graph,
    options,
    ...(catalog !== undefined ? { catalog } : {}),
    ...(zmodelText !== undefined ? { zmodelText } : {}),
    ...(relZmodel !== undefined ? { zmodelFile: relZmodel } : {}),
  }));

  return diagnostics;
}

function resolveZModelPath(configured: string | undefined, projectRoot: string): string | undefined {
  if (configured) {
    const abs = configured.startsWith("/") ? configured : join(projectRoot, configured);
    return existsSync(abs) ? abs : undefined;
  }
  const candidates = [
    join(projectRoot, "zenstack", "schema.zmodel"),
    join(projectRoot, "prisma", "schema.zmodel"),
    join(projectRoot, "schema.zmodel"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

async function loadCatalogIfPresent(outDir: string, projectRoot: string): Promise<DataCatalogDocument | undefined> {
  const candidates = [
    join(outDir, "data-catalog.json"),
    join(projectRoot, "data-catalog.json"),
    join(projectRoot, "generated", "data-catalog.json"),
  ];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) return undefined;
  try {
    return parseDataCatalogDocument(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return undefined;
  }
}
