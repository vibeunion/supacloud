import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { renderGraphql } from "./graphql";
import { writeFileIfChanged } from "./generate";
import { assertGraphqlOptions } from "./graphql-options";
import { parseDatabaseContractManifest, type DatabaseContractManifest } from "./database-contract-manifest";
import {
  compileDataCatalog,
  parseDataCatalogConfig,
  renderDataCatalog,
  type DataCatalogConfig,
  type DataCatalogDocument,
} from "./data-catalog";
import {
  emitCatalogGrants,
  generateGraphqlSdlFromCatalog,
  generateRestTypesFromCatalog,
  verifyGeneratedModelMatchesZModel,
} from "./data-catalog-generators";
import type { GraphqlOptions } from "./types";

export interface DatabaseContractsOptions {
  rootDir: string;
  outDir: string;
  /** Official Postrust snapshot. Omit when the project does not use Postrust. */
  postrustTypes?: string;
  /** ZenStack query-builder module. Omit when the project does not use ZenStack. */
  modelSchema?: string;
  /** ZModel whose row policies are emitted as RLS. Omit when the project does not project policies. */
  modelPolicy?: string;
  /** Explicit identity/role label for reviewing snapshot provenance. Not an authorization proof. */
  role: string;
  /** Role-scoped snapshot exported from public /graphql/v1. Hosted projects export Postrust Hasura. Omit when GraphQL is unused. */
  graphql?: GraphqlOptions;
  /**
   * ZenStack ZModel that owns REST and GraphQL.
   * REST execution is not the schema owner. Public GraphQL stays `/graphql/v1`.
   */
  catalog?: DataCatalogConfig;
  /** Registry emitted by application or database code generation. Tracked for contract freshness. */
  rpcRegistry?: string;
  /** Generated or exported RPC catalog. Tracked for contract freshness. */
  rpcCatalog?: string;
  /** Ordered complete migration history. */
  migrations: readonly string[];
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function importPath(out: string, path: string): string {
  const value = relative(out, path).replaceAll("\\", "/").replace(/\.(?:d\.)?[cm]?ts$/, "");
  return value.startsWith(".") ? value : `./${value}`;
}

export function parseDatabaseContractsOptions(value: unknown, directory: string): DatabaseContractsOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected database contracts configuration");
  const allowed = ["rootDir", "outDir", "postrustTypes", "modelSchema", "modelPolicy", "role", "graphql", "catalog", "rpcRegistry", "rpcCatalog", "migrations"];
  if (Object.keys(value).some((name) => !allowed.includes(name))) throw new TypeError("Unknown database contracts option");
  const field = (name: string) => {
    const result: unknown = Reflect.get(value, name);
    if (typeof result !== "string" || !result.trim()) throw new TypeError(`Missing database contracts ${name}`);
    return result;
  };
  const optionalPath = (name: string): string | undefined => {
    if (!Object.hasOwn(value, name)) return undefined;
    return field(name);
  };
  const postrustTypes = optionalPath("postrustTypes");
  const modelSchema = optionalPath("modelSchema");
  const modelPolicy = optionalPath("modelPolicy");
  const rpcRegistry = optionalPath("rpcRegistry");
  const rpcCatalog = optionalPath("rpcCatalog");
  const graphqlPresent = Object.hasOwn(value, "graphql");
  const catalog = Object.hasOwn(value, "catalog") ? parseDataCatalogConfig(Reflect.get(value, "catalog"), directory) : undefined;
  if (!postrustTypes && !modelSchema && !modelPolicy && !graphqlPresent && !catalog) {
    throw new TypeError("Database contracts require postrustTypes, modelSchema, modelPolicy, graphql, or catalog");
  }
  let graphql: GraphqlOptions | undefined;
  if (graphqlPresent) {
    const candidate: unknown = Reflect.get(value, "graphql");
    assertGraphqlOptions(candidate);
    graphql = { ...candidate, schema: resolve(directory, candidate.schema) };
  }
  const migrations: unknown = Reflect.get(value, "migrations");
  if (!Array.isArray(migrations) || !migrations.every((entry): entry is string => typeof entry === "string" && entry.endsWith(".sql"))) {
    throw new TypeError("migrations must be an ordered list of SQL files");
  }
  return {
    rootDir: resolve(directory, field("rootDir")), outDir: resolve(directory, field("outDir")),
    ...(postrustTypes ? { postrustTypes: resolve(directory, postrustTypes) } : {}),
    ...(modelSchema ? { modelSchema: resolve(directory, modelSchema) } : {}),
    ...(modelPolicy ? { modelPolicy: resolve(directory, modelPolicy) } : {}),
    role: field("role"),
    ...(graphql ? { graphql } : {}),
    ...(catalog ? { catalog } : {}),
    ...(rpcRegistry ? { rpcRegistry: resolve(directory, rpcRegistry) } : {}),
    ...(rpcCatalog ? { rpcCatalog: resolve(directory, rpcCatalog) } : {}),
    migrations: migrations.map((file) => resolve(directory, file)),
  };
}

async function assertPostrustSnapshot(path: string): Promise<void> {
  const snapshot = await readFile(path, "utf8");
  const syntax = (await ts.createSourceFile(path, snapshot, ts.ScriptTarget.Latest, true));
  const database = syntax.statements.find((node) =>
    (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name.text === "Database"
    && node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
  if (!database) throw new Error("Postrust snapshot must export Database from the official type generator");
  await using program = (await ts.createProgram([path], {
    strict: true, noEmit: true, skipLibCheck: true, types: [], target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  }));
  if ((await ts.getPreEmitDiagnostics(program)).length) throw new Error("Postrust snapshot has TypeScript errors");
}

/** One offline entrypoint; preserves each protocol's native type semantics and generated validators. */
export async function generateDatabaseContracts(options: DatabaseContractsOptions, check = false) {
  const rootDir = resolve(options.rootDir), outDir = resolve(options.outDir);
  const postrustTypes = options.postrustTypes ? resolve(rootDir, options.postrustTypes) : undefined;
  const modelSchema = options.modelSchema ? resolve(rootDir, options.modelSchema) : undefined;
  const modelPolicy = options.modelPolicy ? resolve(rootDir, options.modelPolicy) : undefined;
  if (!postrustTypes && !modelSchema && !modelPolicy && !options.graphql && !options.catalog) {
    throw new TypeError("Database contracts require postrustTypes, modelSchema, modelPolicy, graphql, or catalog");
  }
  if (options.catalog && modelPolicy && resolve(rootDir, modelPolicy) !== resolve(rootDir, options.catalog.schema)) {
    throw new Error("catalog.schema is the ZenStack schema owner; modelPolicy must be that same file");
  }
  if (postrustTypes) await assertPostrustSnapshot(postrustTypes);
  const artifacts = options.graphql ? await renderGraphql({ rootDir, outDir, graphql: options.graphql }) : { diagnostics: [], files: {} };
  if (artifacts.diagnostics.some((item) => item.severity === "error")) {
    throw new Error(artifacts.diagnostics.map((item) => item.message).join("\n"));
  }
  const inputs: Record<string, string> = {};
  const addInput = async (path: string) => {
    const absolute = resolve(rootDir, path);
    inputs[relative(rootDir, absolute).replaceAll("\\", "/")] = hash(await readFile(absolute, "utf8"));
  };
  if (postrustTypes) await addInput(postrustTypes);
  let parsedModelSourceFile: ts.SourceFile | undefined;
  if (modelSchema) {
    await addInput(modelSchema);
    // Track local type imports too: a split ZenStack schema must invalidate the contract.
    await using modelProgram = (await ts.createProgram([modelSchema], {
      noEmit: true, noLib: true, moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022, types: [], skipLibCheck: true,
    }));
    parsedModelSourceFile = modelProgram.getSourceFile(modelSchema);
    for (const source of modelProgram.getSourceFiles()) {
      if (!source.isDeclarationFile && !source.fileName.includes("/node_modules/")) await addInput(source.fileName);
    }
  }
  if (options.graphql) await addInput(resolve(rootDir, options.graphql.schema));
  let catalogDocument: DataCatalogDocument | undefined;
  let catalogSource: string | undefined;
  let generatedRestTypes: string | undefined;
  let generatedGraphqlSdl: string | undefined;
  let generatedGrantsSql: string | undefined;
  if (options.catalog) {
    const schemaPath = resolve(rootDir, options.catalog.schema);
    const schemaRelative = relative(rootDir, schemaPath).replaceAll("\\", "/");
    if (!schemaRelative || schemaRelative.startsWith("..")) throw new Error("catalog.schema must stay inside rootDir");
    catalogSource = await readFile(schemaPath, "utf8");
    let modelEquivalenceVerified = false;
    if (options.catalog.verifyModelEquivalence) {
      if (!modelSchema) {
        throw new Error("model-schema-mismatch: catalog.verifyModelEquivalence requires modelSchema");
      }
      const preliminary = await compileDataCatalog({
        source: catalogSource,
        schemaPath: schemaRelative,
        restExecution: options.catalog.restExecution,
      });
      const equivalence = await verifyGeneratedModelMatchesZModel(
        preliminary,
        await readFile(modelSchema, "utf8"),
        parsedModelSourceFile,
      );
      if (!equivalence.equal) {
        const firstReason = equivalence.missingModels[0]
          ? `missing model '${equivalence.missingModels[0]}'`
          : equivalence.extraModels[0]
            ? `extra model '${equivalence.extraModels[0]}'`
            : equivalence.fieldMismatches[0]?.reason ?? equivalence.enumMismatches[0]?.reason ?? "schema mismatch";
        throw new Error(`model-schema-mismatch: generated TypeScript model does not match ZModel: ${firstReason}`);
      }
      modelEquivalenceVerified = true;
    }
    catalogDocument = await compileDataCatalog({
      source: catalogSource,
      schemaPath: schemaRelative,
      restExecution: options.catalog.restExecution,
      ...(options.catalog.emitRestTypes !== undefined ? { emitRestTypes: options.catalog.emitRestTypes } : {}),
      ...(options.catalog.emitGraphqlSdl !== undefined ? { emitGraphqlSdl: options.catalog.emitGraphqlSdl } : {}),
      ...(options.catalog.emitGrants !== undefined ? { emitGrants: options.catalog.emitGrants } : {}),
      modelEquivalenceVerified,
      ...(options.catalog.dbPreRequestVerified !== undefined ? { dbPreRequestVerified: options.catalog.dbPreRequestVerified } : {}),
    });
    if (options.catalog.emitRestTypes) {
      generatedRestTypes = generateRestTypesFromCatalog(catalogDocument);
    }
    if (options.catalog.emitGraphqlSdl) {
      const gqlRole = options.role === "anon" || options.role === "authenticated" || options.role === "service_role"
        ? options.role
        : "authenticated";
      generatedGraphqlSdl = generateGraphqlSdlFromCatalog(catalogDocument, { role: gqlRole });
    }
    if (options.catalog.emitGrants) {
      generatedGrantsSql = (await emitCatalogGrants(catalogSource, {
        role: options.role,
        ...(options.catalog.forceRls !== undefined ? { forceRls: options.catalog.forceRls } : {}),
        ...(options.catalog.includeAnonPolicies !== undefined ? { includeAnon: options.catalog.includeAnonPolicies } : {}),
      })).sql;
    }
    await addInput(schemaPath);
  }
  if (options.rpcRegistry) await addInput(options.rpcRegistry);
  if (options.rpcCatalog) await addInput(options.rpcCatalog);
  let policyRls: string | undefined;
  if (modelPolicy) {
    const { emitPolicyRls, policyRlsDivergence, PolicyRlsError } = await import("@supacloud/db/source-contracts");
    await addInput(modelPolicy);
    let emitted;
    try {
      emitted = emitPolicyRls(await readFile(modelPolicy, "utf8"), {
        ...(options.catalog?.forceRls !== undefined ? { forceRls: options.catalog.forceRls } : {}),
        ...(options.catalog?.includeAnonPolicies ? { roles: ["anon", "authenticated"] } : {}),
      });
    }
    catch (error) {
      if (error instanceof PolicyRlsError) throw new Error(`policy-rls-unsupported: ${error.message}`);
      throw error;
    }
    const migrationSql = await Promise.all(options.migrations.map(path => readFile(resolve(rootDir, path), "utf8")));
    const missing = policyRlsDivergence(emitted, migrationSql);
    if (missing.length) {
      throw new Error(`policy-rls-mismatch: model row policy RLS is missing from the database contract migrations: ${(missing[0] ?? "").slice(0, 180)}`);
    }
    policyRls = emitted.sql;
  }
  if (new Set(options.migrations.map((path) => resolve(rootDir, path))).size !== options.migrations.length) {
    throw new Error("Duplicate migration in database contracts configuration");
  }
  for (const path of options.migrations) await addInput(path);
  const barrel = ["// GENERATED BY @supacloud/compiler database-contracts. Do not edit."];
  if (postrustTypes) {
    barrel.push(`export type { Database } from ${JSON.stringify(importPath(outDir, postrustTypes))};`);
    barrel.push('export type { QueryData, QueryResult, QueryError } from "@supabase/supabase-js";');
  } else if (generatedRestTypes !== undefined) {
    barrel.push('export type { Database, Json } from "./rest-types";');
    barrel.push('export type { QueryData, QueryResult, QueryError } from "@supabase/supabase-js";');
  }
  if (modelSchema) barrel.push(`export type ModelSchema = typeof import(${JSON.stringify(importPath(outDir, modelSchema))});`);
  if (options.graphql) barrel.push('export * from "./graphql";');
  if (catalogDocument) {
    barrel.push("// ZenStack data catalog: data-catalog.json. Schema owner is ZenStack. Public GraphQL is /graphql/v1 (Postrust Hasura).");
  }
  barrel.push("");
  const files: Record<string, string> = { ...artifacts.files, "database.ts": barrel.join("\n") };
  if (catalogDocument) files["data-catalog.json"] = renderDataCatalog(catalogDocument);
  if (generatedRestTypes !== undefined) files["rest-types.ts"] = generatedRestTypes;
  if (generatedGraphqlSdl !== undefined) files["catalog.graphql"] = generatedGraphqlSdl;
  if (generatedGrantsSql !== undefined) files["grants.sql"] = generatedGrantsSql;
  if (policyRls !== undefined) files["rls.sql"] = policyRls;
  const manifest = {
    version: 1, role: options.role,
    inputs: Object.fromEntries(Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b))),
    migrationOrder: options.migrations.map((path) => relative(rootDir, resolve(rootDir, path)).replaceAll("\\", "/")),
    outputs: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([file, text]) => [file, hash(text)])),
  };
  const fingerprint = hash(JSON.stringify({
    inputs: manifest.inputs,
    migrationOrder: manifest.migrationOrder,
  }));
  const typedManifest: DatabaseContractManifest = parseDatabaseContractManifest({ ...manifest, fingerprint });
  files["database.manifest.json"] = JSON.stringify(typedManifest, null, 2) + "\n";
  const mismatches: string[] = [];
  for (const [file, content] of Object.entries(files)) {
    const path = resolve(outDir, file);
    let current: string | undefined;
    try { current = await readFile(path, "utf8"); } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (current !== content) mismatches.push(file);
  }
  if (!check) {
    await mkdir(outDir, { recursive: true });
    // Manifest is the completion marker and is written last.
    for (const [file, content] of Object.entries(files)) await writeFileIfChanged(resolve(outDir, file), content);
  }
  return { upToDate: mismatches.length === 0, mismatches, written: check ? [] : mismatches, manifest: typedManifest };
}

export async function runDatabaseContractsFile(path: string, check = false) {
  const absolute = resolve(path);
  const value: unknown = JSON.parse(await readFile(absolute, "utf8"));
  return generateDatabaseContracts(parseDatabaseContractsOptions(value, dirname(absolute)), check);
}
