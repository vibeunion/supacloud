#!/usr/bin/env node
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { analyzeProject } from "./analyze";
import { checkProject, compileProject } from "./compile";
import {
  formatAspectAdeReviewMarkdown,
  formatAspectDiffText,
  materializeProjectAspects,
  renderAspectDiffPreview,
} from "./aspect-diff";
import { renderAspectHtmlReport } from "./aspect-html-report";
import {
  buildAspectIntrospectionManifest,
  formatAspectIntrospectionText,
  queryAspectIntrospectionManifest,
} from "./aspect-introspection";
import { createSarifReportWithFixes, serializeSarifReport } from "./sarif-report";
import {
  aggregateWorkspaceAspectIntrospection,
  executeCompilerMcpTool,
  formatWorkspaceAspectIntrospectionText,
  verifyVcsCleanSourceTree,
} from "./workspace-and-platform";
import { resolveDefaultAspects } from "./default-aspects";
import { evaluateDeprecationLifecycle, getDeprecationEntry } from "./deprecations";
import { startStdioContentMapperServer } from "./content-mapper";
import { compileDataCatalog, parseDataCatalogDocument, type DataCatalogDocument } from "./data-catalog";
import { runDatabaseContractsFile } from "./database-contracts";
import { bundleEdgeFunctionArtifact } from "./edge-bundle";
import {
  compileDerivedDeliveryBinary,
  derivePgoOptimizedDeliveryBinary,
  explainBunAotSlowPaths,
  type AotDeliveryTier,
  type StandaloneBunCompileMode,
} from "./standalone-binary";
import { pullGraphqlSchema } from "./graphql-schema";
import {
  createContextPack,
  doctorProject,
  explainGraph,
  formatAotTrustReportText,
  formatAspectInspectionText,
  formatDoctorCheck,
  formatGraph,
  inspectAotTrustReport,
  inspectApplicationAspects,
} from "./inspect";
import { startStdioLanguageServer } from "./lsp";
import { generateMultiLangClient } from "./multi-lang-client";
import { buildHealthCheckGraph } from "./health-graph";
import { createExecutionContextPack, readExecutionMetadata, ExecutionContextError } from "./execution-context";
import { createApplicationDevelopmentContext, formatApplicationDevelopmentContext } from "./application-development";
import {
  resolveEnvironmentBindings,
  formatEnvironmentBindings,
  EnvironmentBindingError,
  resolveRuntimeBindings,
  formatRuntimeBindings,
  type RuntimeBindingProfile,
} from "./environment-bindings";
import { readEnvironmentBindingsFile } from "./environment-bindings-file";
import { createDeliveryExecutionContextPack, DeliveryContextError } from "./delivery-context";
import { watchProject } from "./watch";
import type { Diagnostic, ModuleBoundaryPresetName } from "./types";
import { compileOptionsFromConfig, loadSupacloudConfig, lowerFabricsConfig, resolveSupacloudConfig } from "./config";
import { applyDiagnosticFix } from "./fixes";
import { runPreviewFixCommand } from "./preview-fix-cli";
import { runReleaseEvidenceCommand } from "./release-evidence-cli";
import { createDiagnosticReport, toEditorDiagnostics, createEditorCodeActions } from "./diagnostics";
import { GraphqlConfigurationError } from "./graphql-options";
import { planDeliveryProject, formatDeliveryPlan } from "./delivery-plan";
import { DeliveryConfigurationError } from "./delivery-schema";
import { buildDeliveryProject } from "./delivery-build";
import { migrateProject } from "./migrations";
import {
  assessMigration,
  formatMigrationAssessment,
  type MigrationRenderMode,
} from "./migration-assess";
import {
  diffOpenApiDocuments,
  exportGeneratedOpenApiJson,
  formatOpenApiDiff,
  OpenApiDocumentError,
  readOpenApiJson,
} from "./openapi-tools";
import { createProjectSemanticSnapshot, diffSemanticSnapshots, createSemanticLens, parseSemanticSnapshot } from "./semantic";
import {
  checkGraphqlCompatibility,
  createRoleSnapshotReport,
  diffGraphqlSchemas,
  readGraphqlSchema,
  type GraphqlGovernancePolicy,
} from "./graphql-governance";

function isModuleBoundaryPresetName(value: string | undefined): value is ModuleBoundaryPresetName {
  return value === "modular-monolith"
    || value === "feature-slices"
    || value === "vertical-slices"
    || value === "angular-enterprise"
    || value === "angular"
    || value === "clean-architecture"
    || value === "domain-driven";
}

function isMigrationRenderMode(value: string | undefined): value is MigrationRenderMode {
  return value === "unspecified"
    || value === "browser"
    || value === "ssr"
    || value === "edge"
    || value === "trusted-server";
}

function printUsage(): void {
  console.log(`
@supacloud/compiler CLI

Usage:
  supacloud-compiler compile [rootDir] [--vcs-clean] [--sarif <file|->] [options]
  supacloud-compiler check   [rootDir] [--vcs-clean] [--offline] [--sarif <file|->] [options]
  supacloud-compiler diagnostics [rootDir] [--sarif <file|->] [--json]
  supacloud-compiler dev     [rootDir] [options]
  supacloud-compiler graph   [rootDir] [options]
  supacloud-compiler health-graph [rootDir] [--json]
  supacloud-compiler explain <name> [rootDir] [options]
  supacloud-compiler context <name> [rootDir] [options]
  supacloud-compiler aot [rootDir] [--target <name>] [--zmodel <path>] [--json] [options]
  supacloud-compiler aspects [rootDir] [--target <name>] [--introspect] [--workspace] [--diff] [--ade] [--html <file|->] [--materialize] [--strip-config] [--write] [--json] [options]
  supacloud-compiler mcp-tool <toolName> [--project <dir>] [--args <json>]
  supacloud-compiler lens [rootDir] [--target <name>] [--detail] [options]
  supacloud-compiler semantic-diff <base.json> <current.json> [--json]
  supacloud-compiler preview-fix --production <dir> --preview <dir> --preview-id <uuid> --project-ref <ref> --application-id <id> --environment-id <id> --property transaction|idempotency --value required|none [--json]
  supacloud-compiler dev-context [rootDir] [options]
  supacloud-compiler environment-bindings [rootDir] [options]
  supacloud-compiler release-evidence --delivery-manifest <file> --delivery-target <name> [--json]
  supacloud-compiler doctor  [rootDir] [--production] [options]
  supacloud-compiler migrate [rootDir] [options]
  supacloud-compiler migration-assess [rootDir] [options]
  supacloud-compiler plan    [rootDir] [options]
  supacloud-compiler build-delivery [rootDir] [options]
  supacloud-compiler derive-binary <bundlePath> --expected-sha256 <hex> --out <outfile> [--tier <compatible|aot-compatible|native-aot>] [--publish-aot|--publish-aot=compatible|--no-publish-aot] [--mode <bytecode|aot>] [--pure-aot] [--no-compile-runtime] [--disallow-code-generation-from-strings [strict|true|false]] [--invariant-globalization] [--trim-locales <csv>] [--no-compile-function-source|--keep-function-source] [--external-sourcemap] [--bytecode-order <file>] [--aot-order <file>] [--aot-record-order] [--pgo-auto] [--pgo-probe-arg <arg>] [--pgo-probe-timeout-ms <ms>] [--pgo-save-order <path>] [--no-trim] [--no-minify] [--json]
  supacloud-compiler explain-aot <entrypoint> [--app-only] [--limit <n>] [--timeout-ms <ms>] [--json]
  supacloud-compiler bundle-edge <entrypoint> [--out <outfile>] [--slug <slug>] [--file-type <stub|memory-only>] [--no-minify] [--verify-zero-eval] [--json]
  supacloud-compiler openapi-export <openapi-module> <output.json> [options]
  supacloud-compiler openapi-diff <base.json> <current.json> [options]
  supacloud-compiler fix     <fix.json> [options]
  supacloud-compiler graphql-schema --url <project-url> --key-env <name> [--token-env <name>]
  supacloud-compiler graphql compatibility --schema <schema> --documents <file>... [--policy <json>]
  supacloud-compiler graphql diff --base <schema> --current <schema>
  supacloud-compiler graphql roles --role <name= schema>...
  supacloud-compiler database-contracts <config.json> [--check]
  supacloud-compiler client-sdk --lang <python|go|dart> [--catalog <data-catalog.json>] [--openapi <openapi.json>] [--out <dir>] [--package <name>]
  supacloud-compiler lsp [--root <dir>]
  supacloud-compiler content-mapper

Commands:
  compile             Compile application modules and generate artifacts
  check               Check artifact drift and run governance gates
  diagnostics         Read-only editor diagnostics and validated semantic code actions
  dev                 Watch source files and recompile on changes
  graph               Print the discovered application graph
  explain             Explain a module, provider, or external token
  context             Extract an AI-sized module context pack
  aot                 Inspect static AOT coverage and streaming/route catalog field-trust proofs
  explain-aot         Analyze Bun 1.5 --compile --aot --explain=json slow-path causes
  aspects             Inspect woven aspects, preview unified diffs, or materialize (divorce) them into source
  lens                Print a read-only semantic lens over the compiler graph
  semantic-diff       Compare two persisted semantic snapshots
  preview-fix         Edit, compile, invoke, and record a timeline inside one isolated preview. Does not deploy or write production.
  dev-context         Print the read-only application development context for tooling/console/MCP consumers
  environment-bindings Resolve static per-environment resource bindings without credentials
  release-evidence    Summarize one immutable target without loading project configuration
  doctor              Run project and generated-artifact health checks
  migrate             Preview or apply versioned source migrations
  migration-assess    Produce a read-only migration compatibility report
  plan                Preview deterministic workload targets without writing or deploying
  build-delivery      Build local factories or explicit HTTP/worker hosts and an atomic manifest (Bun)
  openapi-export      Export a generated OpenAPI module to a standalone JSON document
  openapi-diff        Compare two OpenAPI JSON documents and fail on breaking changes
  graphql-schema      Explicitly export a caller-scoped schema to the configured local file

Options:
  --root, -r <dir>    Application source root (default: ./src, or first positional argument)
  --out, -o <dir>     Artifact output directory (default: ./generated)
  --strict            Enable type-safety gates and treat all warnings as errors (default)
  --no-strict         Disable strict diagnostics (local migration escape hatch)
  --strict-deprecations     Promote active SC9xxx deprecation warnings to compile errors
  --no-strict-deprecations  Keep active SC9xxx deprecations as warnings until their removeIn version
  --client            Generate typed API client in client.ts (default)
  --no-client         Do not generate client.ts
  --openapi           Generate OpenAPI 3.1 module in openapi.ts (default)
  --no-openapi        Do not generate openapi.ts
  --permissions       Generate typed permissions registry (default)
  --no-permissions    Do not generate permissions.ts
  --health            Generate static Terminus health manifest in health.ts
  --no-health         Do not generate health.ts
  --validators        Emit standalone generated/validators.ts module
  --no-validators     Do not emit generated/validators.ts (default)
  --route-validators  Embed static TypeBox Code() route validators in application.ts (default)
  --no-route-validators  Disable inline static route validators in application.ts
  --no-graphql        Explicitly disable configured GraphQL contracts for this run
  --url <url>         Project base URL for graphql-schema (HTTPS outside loopback)
  --key-env <name>    Environment variable holding a public project key; never the key itself
  --token-env <name>  Environment variable holding the intended user's access token
  --check             graphql-schema: compare the remote schema without changing the snapshot
  --debounce <ms>     Debounce source changes in dev mode (default: 100)
  --json              Print machine-readable output for compile/check/graph/explain/context/lens/semantic-diff/doctor/migration-assess/plan/build-delivery/openapi-export/openapi-diff
  --detail            lens: include the per-node value payload (larger output)
  --events <file>     Read a metadata JSON envelope or starter execution JSON lines (requires --request-id and --json)
  --request-id <id>   Select one opaque request ID from --events; context remains read-only
  --delivery-manifest <file>  Correlate context using an immutable build, not current source
  --delivery-target <name>    Target in --delivery-manifest (requires execution metadata)
  --environment <name>        environment-bindings: required explicit environment name
  --bindings-file <file>      environment-bindings: file relative to rootDir (default: supacloud.environments.json)
  --profile <name>            environment-bindings: classify fast | integration bindings without connecting
  --space <n>         openapi-export: JSON indentation (0-10, default: 2)
  --delivery <file>   plan/build-delivery: validated JSON configuration (overrides config.delivery)
  --offline           Run database governance as offline contract checks without remote Catalog reconciliation
  --dry-run           Preview a fix without writing the target file
  --write             Apply a fix or migration to disk (preview-only by default)
  --from-version      Migration source-format checkpoint (requires --to-version)
  --to-version        Migration target checkpoint; verifies installed dependencies
  --baseline-ref <ref> Git ref providing baseline <outDir>/openapi.json for migration-assess
  --baseline-openapi  OpenAPI baseline JSON for migration-assess
  --current-openapi   Current OpenAPI JSON for migration-assess
  --render-mode       Optional browser | ssr | edge | trusted-server label; SSR is never required
  --preset, -p <name> Architecture preset ('modular-monolith' | 'angular-enterprise' | 'clean-architecture')
  --help, -h          Show this help
`);
}

async function runGraphqlGovernanceCommand(args: string[]): Promise<boolean> {
  if (args[0] !== "graphql" || !args[1]) return false;
  const subcommand = args[1];
  const values = new Map<string, string[]>();
  for (let index = 2; index < args.length; index++) {
    const flag = args[index];
    if (!flag?.startsWith("--")) throw new Error(`graphql ${subcommand} accepts named options only`);
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    const entries = values.get(flag) ?? [];
    entries.push(value);
    values.set(flag, entries);
  }
  const one = (flag: string): string | undefined => values.get(flag)?.[0];
  if (subcommand === "compatibility") {
    const schemaPath = one("--schema");
    const documentPaths = values.get("--documents") ?? [];
    if (!schemaPath || documentPaths.length === 0) throw new Error("graphql compatibility requires --schema and at least one --documents");
    const schema = await readGraphqlSchema(schemaPath);
    const documents = await Promise.all(documentPaths.map(async (path) => ({ path, source: await readFile(resolve(path), "utf8") })));
    let policy: GraphqlGovernancePolicy = {};
    const policyPath = one("--policy");
    if (policyPath) policy = JSON.parse(await readFile(resolve(policyPath), "utf8")) as GraphqlGovernancePolicy;
    const report = checkGraphqlCompatibility(schema.schema, documents, policy);
    const result = {
      ok: report.ok,
      schema: { path: schema.path, schemaHash: schema.schemaHash, schemaNormalizedHash: schema.schemaNormalizedHash },
      features: report.features,
      operations: report.operations,
      diagnostics: report.diagnostics,
    };
    console.log(JSON.stringify(result, null, 2));
    if (!report.ok) process.exitCode = 1;
    return true;
  }
  if (subcommand === "diff") {
    const basePath = one("--base");
    const currentPath = one("--current");
    if (!basePath || !currentPath) throw new Error("graphql diff requires --base and --current");
    const [base, current] = await Promise.all([readGraphqlSchema(basePath), readGraphqlSchema(currentPath)]);
    const result = diffGraphqlSchemas(base.schema, current.schema);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return true;
  }
  if (subcommand === "roles") {
    const roleValues = values.get("--role") ?? [];
    if (roleValues.length === 0) throw new Error("graphql roles requires at least one --role name=schema");
    const roles = await Promise.all(roleValues.map(async (value) => {
      const separator = value.indexOf("=");
      if (separator <= 0) throw new Error("--role must use name=schema");
      const role = value.slice(0, separator);
      const path = value.slice(separator + 1);
      return { role, path, source: await readFile(resolve(path), "utf8") };
    }));
    const result = createRoleSnapshotReport(roles);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return true;
  }
  throw new Error(`Unknown graphql governance command "${subcommand}"`);
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printUsage();
    process.exit(0);
  }

  const command = args[0];
  if (await runGraphqlGovernanceCommand(args)) return;
  if (command === "preview-fix") {
    await runPreviewFixCommand(args.slice(1));
    return;
  }
  if (command === "release-evidence") {
    await runReleaseEvidenceCommand(args.slice(1));
    return;
  }
  if (command === "derive-binary") {
    const bundlePath = args[1];
    if (!bundlePath || bundlePath.startsWith("-")) {
      throw new Error(
        "derive-binary requires <bundlePath> (Stage-1 index.js or index.aot.ts), --expected-sha256 <hex>, and --out <outfile>",
      );
    }
    let expectedSha256: string | undefined;
    let outfile: string | undefined;
    let objectId: string | undefined;
    let publishAot: boolean | "compatible" | undefined;
    let tier: AotDeliveryTier | undefined;
    let mode: StandaloneBunCompileMode | undefined;
    let pureAot: boolean | undefined;
    let compileRuntime: boolean | undefined;
    let disallowCodeGenerationFromStrings: boolean | "strict" | undefined;
    let invariantGlobalization: boolean | undefined;
    let trimLocales: string | undefined;
    let stripFunctionSource: boolean | undefined;
    let externalSourcemap: boolean | undefined;
    let trim = true;
    let minify = true;
    let aotRecordOrder = false;
    let pgoAuto = false;
    const pgoProbeArgs: string[] = [];
    let pgoProbeTimeoutMs: number | undefined;
    let pgoSaveOrder: string | undefined;
    const bytecodeOrders: string[] = [];
    const aotOrders: string[] = [];
    let expectedBunVersion: string | undefined;
    let expectedBunRevision: string | undefined;
    let timeoutMs: number | undefined;
    let jsonOut = false;

    for (let idx = 2; idx < args.length; idx += 1) {
      const flag = args[idx];
      const next = args[idx + 1];
      if ((flag === "--out" || flag === "-o") && next && !next.startsWith("-")) {
        outfile = args[++idx];
      } else if (flag === "--expected-sha256" && next && !next.startsWith("-")) {
        expectedSha256 = args[++idx];
      } else if (flag === "--object-id" && next && !next.startsWith("-")) {
        objectId = args[++idx];
      } else if (flag === "--tier") {
        if (next === "compatible" || next === "aot-compatible" || next === "native-aot") {
          tier = args[++idx] as AotDeliveryTier;
        } else {
          throw new Error(`Invalid --tier value: ${String(next ?? "")}. Expected "compatible" | "aot-compatible" | "native-aot".`);
        }
      } else if (flag === "--publish-aot") {
        publishAot = true;
      } else if (flag === "--publish-aot=compatible") {
        publishAot = "compatible";
      } else if (flag === "--no-publish-aot") {
        publishAot = false;
      } else if (flag === "--mode" && (next === "bytecode" || next === "aot")) {
        mode = args[++idx] as StandaloneBunCompileMode;
      } else if (flag === "--pure-aot") {
        pureAot = true;
      } else if (flag === "--no-compile-runtime") {
        compileRuntime = false;
      } else if (flag === "--disallow-code-generation-from-strings") {
        if (next === "strict" || next === "true" || next === "false") {
          const rawVal = args[++idx]!;
          disallowCodeGenerationFromStrings = rawVal === "strict" ? "strict" : rawVal === "true";
        } else {
          disallowCodeGenerationFromStrings = "strict";
        }
      } else if (flag === "--invariant-globalization") {
        invariantGlobalization = true;
      } else if (flag === "--trim-locales" && next && !next.startsWith("-")) {
        trimLocales = args[++idx];
      } else if (flag === "--no-compile-function-source") {
        stripFunctionSource = true;
      } else if (flag === "--keep-function-source") {
        stripFunctionSource = false;
      } else if (flag === "--external-sourcemap") {
        externalSourcemap = true;
      } else if (flag === "--no-trim") {
        trim = false;
      } else if (flag === "--trim") {
        trim = true;
      } else if (flag === "--no-minify") {
        minify = false;
      } else if (flag === "--minify") {
        minify = true;
      } else if (flag === "--bytecode-order" && next && !next.startsWith("-")) {
        bytecodeOrders.push(args[++idx]!);
      } else if (flag === "--aot-order" && next && !next.startsWith("-")) {
        aotOrders.push(args[++idx]!);
      } else if (flag === "--aot-record-order") {
        aotRecordOrder = true;
      } else if (flag === "--pgo-auto") {
        pgoAuto = true;
      } else if (flag === "--pgo-probe-arg" && next !== undefined) {
        pgoProbeArgs.push(args[++idx]!);
      } else if (flag === "--pgo-probe-timeout-ms" && next && !next.startsWith("-")) {
        const parsed = Number(args[++idx]);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new Error("--pgo-probe-timeout-ms must be a positive integer");
        }
        pgoProbeTimeoutMs = parsed;
      } else if (flag === "--pgo-save-order" && next && !next.startsWith("-")) {
        pgoSaveOrder = args[++idx];
      } else if (flag === "--expected-bun-version" && next && !next.startsWith("-")) {
        expectedBunVersion = args[++idx];
      } else if (flag === "--expected-bun-revision" && next && !next.startsWith("-")) {
        expectedBunRevision = args[++idx];
      } else if (flag === "--timeout-ms" && next && !next.startsWith("-")) {
        const parsed = Number(args[++idx]);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new Error("--timeout-ms must be a positive integer");
        }
        timeoutMs = parsed;
      } else if (flag === "--json") {
        jsonOut = true;
      } else {
        throw new Error(`Unsupported derive-binary option: ${flag ?? ""}`);
      }
    }

    if (!expectedSha256 || !outfile) {
      throw new Error("derive-binary requires both --expected-sha256 <hex> and --out <outfile>");
    }

    const baseDeriveOptions = {
      bundlePath,
      expectedSha256,
      outfile,
      ...(publishAot === undefined ? {} : { publishAot }),
      ...(tier === undefined ? {} : { tier }),
      ...(mode === undefined ? {} : { mode }),
      ...(pureAot === undefined ? {} : { pureAot }),
      ...(compileRuntime === undefined ? {} : { compileRuntime }),
      ...(disallowCodeGenerationFromStrings === undefined ? {} : { disallowCodeGenerationFromStrings }),
      ...(invariantGlobalization === undefined ? {} : { invariantGlobalization }),
      ...(trimLocales === undefined ? {} : { trimLocales }),
      ...(stripFunctionSource === undefined ? {} : { stripFunctionSource }),
      ...(externalSourcemap === undefined ? {} : { externalSourcemap }),
      trim,
      minify,
      ...(objectId === undefined ? {} : { objectId }),
      ...(expectedBunVersion === undefined ? {} : { expectedBunVersion }),
      ...(expectedBunRevision === undefined ? {} : { expectedBunRevision }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };

    if (pgoAuto) {
      const derived = await derivePgoOptimizedDeliveryBinary({
        ...baseDeriveOptions,
        ...(pgoProbeArgs.length === 0 ? {} : { probeArgs: pgoProbeArgs }),
        ...(pgoProbeTimeoutMs === undefined ? {} : { probeTimeoutMs: pgoProbeTimeoutMs }),
        ...(pgoSaveOrder === undefined ? {} : { saveOrderPath: pgoSaveOrder }),
      });
      if (jsonOut) {
        console.log(JSON.stringify({ ok: true, ...derived }, null, 2));
      } else {
        console.log(
          `Stage-2 PGO ${derived.mode.toUpperCase()} binary derived: ${derived.outfile} (${String(derived.bytes)} bytes, sha256=${derived.sha256}, pgoOrderSha256=${derived.pgoOrderSha256}, pgoRecordedSymbols=${String(derived.pgoRecordedSymbols)})`,
        );
      }
      return;
    }

    const derived = await compileDerivedDeliveryBinary({
      ...baseDeriveOptions,
      aotRecordOrder,
      ...(bytecodeOrders.length === 0 ? {} : { bytecodeOrder: bytecodeOrders }),
      ...(aotOrders.length === 0 ? {} : { aotOrder: aotOrders }),
    });

    if (jsonOut) {
      console.log(JSON.stringify({ ok: true, ...derived }, null, 2));
    } else {
      console.log(
        `Stage-2 ${derived.mode.toUpperCase()} artifact derived: ${derived.outfile} (${String(derived.bytes)} bytes, sha256=${derived.sha256})`,
      );
    }
    return;
  }
  if (command === "explain-aot") {
    const entrypoint = args[1];
    if (!entrypoint || entrypoint.startsWith("-")) {
      throw new Error(
        "explain-aot requires <entrypoint> and optional --app-only, --limit <n>, --timeout-ms <ms>, --json",
      );
    }
    let includeDependencies = true;
    let limit: number | undefined;
    let timeoutMs: number | undefined;
    let jsonOut = false;
    for (let idx = 2; idx < args.length; idx += 1) {
      const flag = args[idx];
      const next = args[idx + 1];
      if (flag === "--app-only") {
        includeDependencies = false;
      } else if (flag === "--limit" && next && !next.startsWith("-")) {
        const parsed = Number(args[++idx]);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new Error("--limit must be a positive integer");
        }
        limit = parsed;
      } else if (flag === "--timeout-ms" && next && !next.startsWith("-")) {
        const parsed = Number(args[++idx]);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new Error("--timeout-ms must be a positive integer");
        }
        timeoutMs = parsed;
      } else if (flag === "--json") {
        jsonOut = true;
      } else {
        throw new Error(`Unsupported explain-aot option: ${flag ?? ""}`);
      }
    }
    const report = await explainBunAotSlowPaths({
      entrypoint,
      includeDependencies,
      ...(limit === undefined ? {} : { limit }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    if (jsonOut) {
      console.log(JSON.stringify(report, null, 2));
    } else if (!report.ok) {
      console.error(`AOT explain failed (exit ${String(report.exitCode)}): ${report.stderr.trim()}`);
    } else {
      console.log(
        `AOT explain: ${String(report.totalCauses)} cause(s) (${String(report.appCausesCount)} app, ${String(report.dependencyCausesCount)} dependency)`,
      );
      for (const cause of report.causes) {
        const loc = cause.file ? `${cause.file}${cause.line !== undefined ? `:${String(cause.line)}` : ""}` : "<unknown>";
        console.log(
          `  #${String(cause.rank)} [${cause.level}] ${cause.reason}${cause.why ? ` (${cause.why})` : ""} at ${loc}${cause.functionName ? ` in ${cause.functionName}` : ""}: ${cause.message}`,
        );
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === "bundle-edge") {
    const entrypoint = args[1];
    if (!entrypoint || entrypoint.startsWith("-")) {
      throw new Error("bundle-edge requires <entrypoint> and optional --out, --slug, --file-type, --no-minify, --verify-zero-eval, --json");
    }
    let outfile: string | undefined;
    let slug: string | undefined;
    let fileTypeMode: "stub" | "memory-only" = "stub";
    let minify = true;
    const verifyZeroEval = true;
    let jsonOut = false;
    for (let idx = 2; idx < args.length; idx += 1) {
      const flag = args[idx];
      if ((flag === "--out" || flag === "-o") && args[idx + 1] && !args[idx + 1]!.startsWith("-")) {
        outfile = args[++idx];
      } else if (flag === "--slug" && args[idx + 1] && !args[idx + 1]!.startsWith("-")) {
        slug = args[++idx];
      } else if (flag === "--file-type" && (args[idx + 1] === "stub" || args[idx + 1] === "memory-only")) {
        fileTypeMode = args[++idx] as "stub" | "memory-only";
      } else if (flag === "--no-minify") {
        minify = false;
      } else if (flag === "--minify") {
        minify = true;
      } else if (flag === "--verify-zero-eval") {
        // Always enforced.
      } else if (flag === "--json") {
        jsonOut = true;
      } else {
        throw new Error(`Unsupported bundle-edge option: ${flag ?? ""}`);
      }
    }
    const built = await bundleEdgeFunctionArtifact({
      entrypoint,
      cwd: process.cwd(),
      ...(slug === undefined ? {} : { slug }),
      ...(outfile === undefined ? {} : { outfile }),
      fileTypeMode,
      minify,
      verifyZeroEval,
    });
    if (jsonOut) {
      console.log(JSON.stringify({
        ok: true,
        slug: built.slug,
        bytes: built.bytes,
        sha256: built.sha256,
        zeroEvalVerified: built.zeroEvalVerified,
        ...(built.legacyEvalOptOut ? { legacyEvalOptOut: true } : {}),
        ...(built.outfile === undefined ? {} : { outfile: built.outfile }),
      }, null, 2));
    } else if (built.outfile) {
      console.log(`Edge Function bundle written: ${built.outfile} (${built.bytes} bytes, sha256=${built.sha256}, zeroEvalVerified=${String(built.zeroEvalVerified)})`);
    } else {
      process.stdout.write(built.code);
    }
    return;
  }
  if (command === "database-contracts") {
    const path = args[1];
    if (!path || path.startsWith("-") || args.slice(2).some((arg) => arg !== "--check")) {
      throw new Error("database-contracts requires <config.json> and optional --check");
    }
    const result = await runDatabaseContractsFile(path, args.includes("--check"));
    console.log(JSON.stringify(result, null, 2));
    if (args.includes("--check") && !result.upToDate) process.exitCode = 1;
    return;
  }
  if (command === "lsp") {
    let lspRoot = process.cwd();
    const rootFlagIdx = args.indexOf("--root");
    if (rootFlagIdx !== -1 && args[rootFlagIdx + 1]) {
      lspRoot = resolve(args[rootFlagIdx + 1]!);
    }
    startStdioLanguageServer({ rootDir: lspRoot });
    await new Promise<never>(() => {});
  }
  if (command === "content-mapper") {
    startStdioContentMapperServer();
    await new Promise<never>(() => {});
  }
  if (command === "client-sdk") {
    let language: "python" | "go" | "dart" | undefined;
    let catalogPath: string | undefined;
    let openapiPath: string | undefined;
    let sdkOutDir: string | undefined;
    let packageName: string | undefined;
    for (let idx = 1; idx < args.length; idx += 1) {
      const flag = args[idx];
      const val = args[idx + 1];
      if ((flag === "--lang" || flag === "-l") && (val === "python" || val === "go" || val === "dart")) {
        language = val;
        idx += 1;
      } else if (flag === "--catalog" && val) {
        catalogPath = val;
        idx += 1;
      } else if (flag === "--openapi" && val) {
        openapiPath = val;
        idx += 1;
      } else if ((flag === "--out" || flag === "-o") && val) {
        sdkOutDir = val;
        idx += 1;
      } else if (flag === "--package" && val) {
        packageName = val;
        idx += 1;
      } else {
        throw new Error(`Unsupported client-sdk option: ${flag ?? ""}`);
      }
    }
    if (!language) {
      throw new Error("client-sdk requires --lang python|go|dart");
    }
    const catalog = catalogPath
      ? parseDataCatalogDocument(JSON.parse(await readFile(resolve(catalogPath), "utf8")))
      : undefined;
    const openapi = openapiPath ? await readOpenApiJson(resolve(openapiPath)) : undefined;
    const generated = generateMultiLangClient({ language, catalog, openapi, packageName });
    if (sdkOutDir) {
      const targetDir = resolve(sdkOutDir);
      await mkdir(targetDir, { recursive: true });
      const targetPath = resolve(targetDir, generated.filename);
      await writeFile(targetPath, generated.content, "utf8");
      console.log(JSON.stringify({ ok: true, language, file: targetPath, summary: generated.summary }, null, 2));
    } else {
      console.log(generated.content);
    }
    return;
  }
  if (command === "mcp-tool") {
    const toolName = args[1]?.trim() ?? "";
    if (!toolName) {
      throw new Error("mcp-tool requires a tool name (e.g. app_aspect_introspect)");
    }
    let mcpProjectDir = process.cwd();
    let mcpArgsJson: Record<string, unknown> = {};
    for (let idx = 2; idx < args.length; idx += 1) {
      const flag = args[idx];
      const val = args[idx + 1];
      if ((flag === "--cwd" || flag === "--project") && val) {
        mcpProjectDir = resolve(process.cwd(), val);
        idx += 1;
      } else if (flag === "--args" && val !== undefined) {
        const parsed = JSON.parse(val) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          mcpArgsJson = parsed as Record<string, unknown>;
        }
        idx += 1;
      } else if (flag && !flag.startsWith("-")) {
        mcpProjectDir = resolve(process.cwd(), flag);
      }
    }
    const mcpResult = await executeCompilerMcpTool({
      projectDir: mcpProjectDir,
      toolName,
      arguments: mcpArgsJson,
    });
    process.stdout.write(`${JSON.stringify(mcpResult)}\n`);
    return;
  }
  if (!command || !["compile", "check", "diagnostics", "dev", "graph", "health-graph", "explain", "context", "aot", "aspects", "lens", "semantic-diff", "dev-context", "environment-bindings", "doctor", "migrate", "migration-assess", "fix", "graphql-schema", "plan", "build-delivery", "openapi-export", "openapi-diff"].includes(command)) {
    console.error(`Error: unknown command "${command}"`);
    printUsage();
    process.exit(1);
  }

  let rootDir: string | undefined;
  let outDir: string | undefined;
  let zmodelOverride: string | undefined;
  let strict: boolean | undefined;
  let strictDeprecations: boolean | undefined;
  let generateClient: boolean | undefined;
  let generateOpenApi: boolean | undefined;
  let generatePermissions: boolean | undefined;
  let generateHealth: boolean | undefined;
  let generateValidators: boolean | undefined;
  let generateRouteValidators: boolean | undefined;
  let preset: ModuleBoundaryPresetName | undefined;
  let debounceMs: number = 100;
  let query: string | undefined;
  const semanticDiffPaths: string[] = [];
  let executionEventsPath: string | undefined;
  let executionRequestId: string | undefined;
  let contextManifest: string | undefined;
  let contextTarget: string | undefined;
  let bindingEnvironment: string | undefined;
  let bindingsFile: string | undefined;
  let bindingProfile: RuntimeBindingProfile | undefined;
  let json: boolean = false;
  let productionDoctor = false;
  let detail = false;
  let dryRun = true;
  let aspectDiff = false;
  let aspectAde = false;
  let aspectIntrospect = false;
  let aspectWorkspace = false;
  let aspectMaterialize = false;
  let aspectHtmlOutPath: string | undefined;
  let sarifOutPath: string | undefined;
  let vcsClean = false;
  let stripConfig = false;
  let fromVersion: string | undefined;
  let toVersion: string | undefined;
  let noGraphql = false;
  let projectUrl: string | undefined;
  let keyEnv: string | undefined;
  let tokenEnv: string | undefined;
  let checkSchema = false;
  let offline = process.env.SUPACLOUD_OFFLINE === "1" || process.env.SUPACLOUD_OFFLINE === "true";
  let deliveryPath: string | undefined;
  let baselineGitRef: string | undefined;
  let baselineOpenApi: string | undefined;
  let currentOpenApi: string | undefined;
  let renderMode: MigrationRenderMode = "unspecified";
  const openApiDiffPaths: string[] = [];
  const openApiExportPaths: string[] = [];
  let openApiExportSpace: number | undefined;
  const deliveryCommand = command === "plan" || command === "build-delivery";
  const openApiDiffCommand = command === "openapi-diff";
  const openApiExportCommand = command === "openapi-export";
  const planFlags = new Set([
    "--delivery", "--root", "-r", "--out", "-o", "--strict", "--no-strict", "--strict-deprecations", "--no-strict-deprecations",
    "--client", "--no-client", "--permissions", "--no-permissions", "--no-graphql",
    "--openapi", "--no-openapi",
    "--validators", "--no-validators", "--route-validators", "--no-route-validators",
    "--json", "--dry-run", "--preset", "-p",
  ]);
  const planValueFlags = new Set(["--delivery", "--root", "-r", "--out", "-o", "--preset", "-p"]);

  for (let i: number = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) throw new Error("Missing command-line argument");
    if (openApiDiffCommand && arg.startsWith("-") && arg !== "--json") {
      throw new Error("openapi-diff accepts only --json and two JSON file paths");
    }
    if (openApiExportCommand && arg.startsWith("-") && arg !== "--json" && arg !== "--space") {
      throw new Error("openapi-export accepts --json, --space and two file paths");
    }
    if (deliveryCommand && arg.startsWith("-")) {
      if (!planFlags.has(arg)) throw new Error("Unsupported plan argument");
      if (command === "build-delivery" && arg === "--dry-run") throw new Error("Use plan for read-only previews");
      const next = args[i + 1];
      if (planValueFlags.has(arg) && (!next || next.startsWith("-"))) {
        throw new Error("Plan option requires a value");
      }
    }
    if (arg === "--delivery") {
      deliveryPath = args[++i];
      if (!deliveryCommand || !deliveryPath || deliveryPath.startsWith("-")) {
        throw new Error("--delivery requires a JSON file and a delivery command");
      }
    } else if (arg === "--root" || arg === "-r") {
      rootDir = args[++i];
    } else if (arg === "--out" || arg === "-o") {
      outDir = args[++i];
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--no-strict") {
      strict = false;
    } else if (arg === "--strict-deprecations") {
      strictDeprecations = true;
    } else if (arg === "--no-strict-deprecations") {
      strictDeprecations = false;
    } else if (arg === "--client") {
      generateClient = true;
    } else if (arg === "--no-client") {
      generateClient = false;
    } else if (arg === "--openapi") {
      generateOpenApi = true;
    } else if (arg === "--no-openapi") {
      generateOpenApi = false;
    } else if (arg === "--permissions") {
      generatePermissions = true;
    } else if (arg === "--no-permissions") {
      generatePermissions = false;
    } else if (arg === "--health") {
      generateHealth = true;
    } else if (arg === "--no-health") {
      generateHealth = false;
    } else if (arg === "--validators") {
      generateValidators = true;
    } else if (arg === "--no-validators") {
      generateValidators = false;
    } else if (arg === "--route-validators") {
      generateRouteValidators = true;
    } else if (arg === "--no-route-validators") {
      generateRouteValidators = false;
    } else if (arg === "--no-graphql") {
      noGraphql = true;
    } else if (arg === "--check") {
      checkSchema = true;
    } else if (arg === "--offline") {
      offline = true;
    } else if (arg === "--url" || arg === "--key-env" || arg === "--token-env") {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      if (arg === "--url") projectUrl = value;
      else if (arg === "--key-env") keyEnv = value;
      else tokenEnv = value;
    } else if (arg === "--debounce") {
      debounceMs = Number(args[++i]);
      if (!Number.isFinite(debounceMs) || debounceMs < 0) {
        console.error("Error: --debounce must be a non-negative number");
        process.exit(1);
      }
    } else if (openApiExportCommand && arg === "--space") {
      const value = args[++i];
      const space = Number(value);
      if (!value || !Number.isInteger(space) || space < 0 || space > 10) {
        throw new Error("openapi-export --space must be an integer from 0 to 10");
      }
      openApiExportSpace = space;
    } else if (arg === "--events" || arg === "--request-id" || arg === "--delivery-manifest" || arg === "--delivery-target") {
      if (command !== "context") throw new Error("Execution metadata options are only supported by context");
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error("Execution metadata option requires a value");
      if (arg === "--events") executionEventsPath = value;
      else if (arg === "--request-id") executionRequestId = value;
      else if (arg === "--delivery-manifest") contextManifest = value;
      else contextTarget = value;
    } else if (arg === "--environment" || arg === "--bindings-file") {
      if (command !== "environment-bindings") throw new Error(`${arg} is only supported by environment-bindings`);
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(`${arg} requires a value`);
      if (arg === "--environment") bindingEnvironment = value;
      else bindingsFile = value;
    } else if (arg === "--profile") {
      if (command !== "environment-bindings") throw new Error("--profile is only supported by environment-bindings");
      const value = args[++i];
      if (value !== "fast" && value !== "integration") throw new Error("--profile requires fast or integration");
      bindingProfile = value;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--production") {
      if (command !== "doctor") throw new Error("--production is only supported by doctor");
      productionDoctor = true;
    } else if (arg === "--detail") {
      if (command !== "lens") throw new Error("--detail is only supported by lens");
      detail = true;
    } else if (arg === "--diff") {
      if (command !== "aspects") throw new Error("--diff is only supported by aspects");
      aspectDiff = true;
    } else if (arg === "--ade" || arg === "--mermaid" || arg === "--token-diff") {
      if (command !== "aspects") throw new Error(`${arg} is only supported by aspects`);
      aspectDiff = true;
      aspectAde = true;
    } else if (arg === "--introspect") {
      if (command !== "aspects") throw new Error("--introspect is only supported by aspects");
      aspectIntrospect = true;
    } else if (arg === "--workspace") {
      if (command !== "aspects") throw new Error("--workspace is only supported by aspects");
      aspectWorkspace = true;
      aspectIntrospect = true;
    } else if (arg === "--vcs-clean") {
      if (command !== "check" && command !== "compile") {
        throw new Error("--vcs-clean is only supported by check and compile");
      }
      vcsClean = true;
    } else if (arg === "--html") {
      if (command !== "aspects") throw new Error("--html is only supported by aspects");
      const value = args[++i];
      if (!value || (value !== "-" && value.startsWith("-"))) throw new Error("--html requires an output HTML file path");
      aspectHtmlOutPath = value;
    } else if (arg === "--sarif") {
      if (command !== "check" && command !== "compile" && command !== "diagnostics") {
        throw new Error("--sarif is only supported by check, compile, and diagnostics");
      }
      const value = args[++i];
      if (!value || (value !== "-" && value.startsWith("-"))) throw new Error("--sarif requires an output .sarif file path");
      sarifOutPath = value;
    } else if (arg === "--materialize") {
      if (command !== "aspects") throw new Error("--materialize is only supported by aspects");
      aspectMaterialize = true;
    } else if (arg === "--strip-config") {
      if (command !== "aspects") throw new Error("--strip-config is only supported by aspects");
      stripConfig = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--zmodel") {
      const val = args[++i];
      if (!val || val.startsWith("-")) throw new Error("--zmodel requires a file path");
      zmodelOverride = val;
    } else if (arg === "--write") {
      if (command === "context" || command === "aot" || command === "dev-context" || command === "diagnostics" || command === "environment-bindings") throw new Error(`${command} is read-only; --write is not supported`);
      if (command === "plan" || command === "migration-assess") throw new Error(`${command} is read-only; --write is not supported`);
      dryRun = false;
    } else if (arg === "--baseline-ref") {
      if (command !== "migration-assess") throw new Error("--baseline-ref is only supported by migration-assess");
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error("--baseline-ref requires a git ref");
      baselineGitRef = value;
    } else if (arg === "--baseline-openapi" || arg === "--current-openapi") {
      if (command !== "migration-assess") throw new Error(`${arg} is only supported by migration-assess`);
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(`${arg} requires a JSON file path`);
      if (arg === "--baseline-openapi") baselineOpenApi = value;
      else currentOpenApi = value;
    } else if (arg === "--render-mode") {
      if (command !== "migration-assess") throw new Error("--render-mode is only supported by migration-assess");
      const value = args[++i];
      if (!isMigrationRenderMode(value)) {
        throw new Error("--render-mode requires browser, ssr, edge or trusted-server");
      }
      renderMode = value;
    } else if (arg === "--from-version" || arg === "--to-version") {
      if (command !== "migrate") throw new Error(`${arg} is only supported by migrate`);
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(`${arg} requires a version`);
      if (arg === "--from-version") fromVersion = value;
      else toVersion = value;
    } else if (arg === "--preset" || arg === "-p") {
      const presetArg = args[++i];
      if (!isModuleBoundaryPresetName(presetArg)) {
        console.error(`Error: --preset requires a known preset, received "${presetArg ?? ""}"`);
        process.exit(1);
      }
      preset = presetArg;
    } else if (openApiDiffCommand && !arg.startsWith("-")) {
      openApiDiffPaths.push(arg);
    } else if (openApiExportCommand && !arg.startsWith("-")) {
      openApiExportPaths.push(arg);
    } else if (command === "semantic-diff" && !arg.startsWith("-")) {
      semanticDiffPaths.push(arg);
    } else if (!arg.startsWith("-") && !rootDir) {
      if ((command === "explain" || command === "context" || command === "fix") && !query) query = arg;
      else rootDir = arg;
    } else if (arg === "--target") {
      if (command !== "lens" && command !== "aot" && command !== "aspects") throw new Error("--target is only supported by lens, aot, and aspects");
      query = args[++i];
      if (!query || query.startsWith("-")) throw new Error("--target requires a value");
    } else if (!arg.startsWith("-") && (command === "explain" || command === "context" || command === "fix") && !query) {
      query = arg;
    } else if (deliveryCommand) {
      throw new Error("Unsupported plan argument");
    }
  }

  if (executionEventsPath !== undefined || executionRequestId !== undefined) {
    if (!executionEventsPath || !executionRequestId || !json || !dryRun) {
      throw new Error("Execution context requires --events, --request-id and --json; --write is not supported");
    }
  }

  if (contextManifest !== undefined || contextTarget !== undefined) {
    if (!contextManifest || !contextTarget || !executionEventsPath || !executionRequestId || !query || !json || !dryRun) {
      throw new Error("Build context requires a manifest, target, subject, events, request ID and --json");
    }
    try {
      const pack = await createDeliveryExecutionContextPack(
        contextManifest, contextTarget, query, await readExecutionMetadata(resolve(executionEventsPath)), executionRequestId,
      );
      console.log(JSON.stringify(pack, null, 2));
    } catch (error) {
      console.log(JSON.stringify({ ok: false,
        error: error instanceof DeliveryContextError || error instanceof ExecutionContextError
          ? error.code : "DELIVERY_CONTEXT_INVALID",
      }, null, 2));
      process.exitCode = 1;
    }
    return;
  }

  if (openApiDiffCommand) {
    if (openApiDiffPaths.length !== 2) {
      throw new Error("openapi-diff requires exactly two JSON file paths: <base.json> <current.json>");
    }
    const basePath = openApiDiffPaths[0];
    const currentPath = openApiDiffPaths[1];
    if (!basePath || !currentPath) throw new Error("openapi-diff requires two JSON file paths");
    const result = diffOpenApiDocuments(
      await readOpenApiJson(resolve(process.cwd(), basePath)),
      await readOpenApiJson(resolve(process.cwd(), currentPath)),
    );
    console.log(json ? JSON.stringify(result, null, 2) : formatOpenApiDiff(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (openApiExportCommand) {
    if (openApiExportPaths.length !== 2) {
      throw new Error("openapi-export requires exactly two file paths: <openapi-module> <output.json>");
    }
    const modulePath = openApiExportPaths[0];
    const outputPath = openApiExportPaths[1];
    if (!modulePath || !outputPath) throw new Error("openapi-export requires an OpenAPI module and output path");
    const result = await exportGeneratedOpenApiJson({
      modulePath: resolve(process.cwd(), modulePath),
      outputPath: resolve(process.cwd(), outputPath),
      ...(openApiExportSpace === undefined ? {} : { space: openApiExportSpace }),
    });
    console.log(json ? JSON.stringify({ ok: true, ...result }, null, 2)
      : result.written ? `OpenAPI JSON written: ${result.path}` : `OpenAPI JSON matches: ${result.path}`);
    return;
  }

  if (command === "semantic-diff") {
    if (semanticDiffPaths.length !== 2) throw new Error("semantic-diff requires exactly two JSON files: <base.json> <current.json>");
    const basePath = semanticDiffPaths[0];
    const currentPath = semanticDiffPaths[1];
    if (!basePath || !currentPath) throw new Error("semantic-diff requires two JSON files");
    const base = parseSemanticSnapshot(JSON.parse(await readFile(resolve(process.cwd(), basePath), "utf8")));
    const current = parseSemanticSnapshot(JSON.parse(await readFile(resolve(process.cwd(), currentPath), "utf8")));
    const result = diffSemanticSnapshots(base, current);
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`SEMANTIC DIFF ${result.baseHash} -> ${result.currentHash}`);
      for (const change of result.changes) console.log(`${change.type.toUpperCase()} ${change.category} ${change.id}: ${change.reasons.join(", ")}`);
      for (const conflict of result.conflicts) console.log(`${conflict.severity.toUpperCase()} ${conflict.code}: ${conflict.message}`);
      console.log(`summary: ${result.summary.added} added, ${result.summary.removed} removed, ${result.summary.changed} changed, ${result.summary.conflicts} conflicts`);
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (command === "migrate") {
    const result = await migrateProject({
      rootDir: rootDir ? resolve(process.cwd(), rootDir) : process.cwd(),
      write: !dryRun,
      ...(fromVersion === undefined ? {} : { fromVersion }),
      ...(toVersion === undefined ? {} : { toVersion }),
    });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const action = result.write ? "changed" : "would change";
      const lines = [`${action} ${result.changedFiles.length} file(s)`];
      for (const file of result.files) {
        lines.push(`  ${file.file}: ${file.replacements} replacement(s)`);
      }
      for (const issue of result.issues) lines.push(`  ${issue.file}:${issue.line ?? 0} ${issue.code}: ${issue.message}`);
      if (result.changedFiles.length === 0 && result.issues.length === 0) lines.push("  no migrations required");
      console.log(lines.join("\n"));
    }
    if (result.issues.length > 0) process.exitCode = 1;
    return;
  }

  if (command === "environment-bindings") {
    if (!bindingEnvironment) {
      console.error("Error: environment-bindings requires --environment");
      process.exitCode = 1;
      return;
    }
    if (bindingProfile && /^(?:prod|production|live|release)(?:[-_]|$)/i.test(bindingEnvironment)) {
      throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_PRODUCTION_FORBIDDEN");
    }
  }

  const loadedConfig = await loadSupacloudConfig(process.cwd());
  if (checkSchema && command !== "graphql-schema") throw new Error("--check is only supported by graphql-schema");
  const defaults = resolveSupacloudConfig(loadedConfig, process.cwd());
  const resolvedRoot = rootDir ? resolve(process.cwd(), rootDir) : defaults.rootDir;
  const resolvedOut = outDir ? resolve(process.cwd(), outDir) : defaults.outDir;
  const configured = compileOptionsFromConfig({
    ...loadedConfig,
    ...(offline && loadedConfig.databaseGovernance?.mode === "enforce"
      ? { databaseGovernance: { ...loadedConfig.databaseGovernance, mode: "check" as const } }
      : {}),
    root: resolvedRoot,
    outDir: resolvedOut,
    ...(strict === undefined ? {} : { strict }),
    ...(strictDeprecations === undefined ? {} : { strictDeprecations }),
    ...(generateClient === undefined ? {} : { generateClient }),
    ...(generateOpenApi === undefined ? {} : { generateOpenApi }),
    ...(generatePermissions === undefined ? {} : { generatePermissions }),
    ...(noGraphql ? { graphql: false } : {}),
  }, process.cwd());
  const compileDefaults = {
    ...configured,
    ...(zmodelOverride === undefined ? {} : { zmodel: zmodelOverride }),
    ...(generateHealth === undefined ? {} : { generateHealth }),
    ...(generateValidators === undefined ? {} : { generateValidators }),
    ...(generateRouteValidators === undefined ? {} : { generateRouteValidators }),
    ...(preset ? { moduleBoundaryPreset: preset } : {}),
  };

  const analyzeWovenCliGraph = async () => {
    const raw = await analyzeProject(
      resolvedRoot,
      compileDefaults.include,
      undefined,
      undefined,
      compileDefaults.effect,
      resolvedOut,
    );
    const loweredPolicies = compileDefaults.fabrics
      ? lowerFabricsConfig(compileDefaults.fabrics).aspectPolicies
      : [];
    const seenPolicyIds = new Set((compileDefaults.aspectPolicies ?? []).map((p) => p.id));
    const effectivePolicies = [
      ...(compileDefaults.aspectPolicies ?? []),
      ...loweredPolicies.filter((p) => !seenPolicyIds.has(p.id)),
    ];
    const woven = await resolveDefaultAspects(
      raw,
      compileDefaults.defaultAspects,
      resolvedRoot,
      effectivePolicies,
      compileDefaults.aspectRules,
      {
        ...(compileDefaults.strictExplicitAspectOrder !== undefined
          ? { strictExplicitAspectOrder: compileDefaults.strictExplicitAspectOrder }
          : {}),
        ...(compileDefaults.contracts ? { contracts: compileDefaults.contracts } : {}),
      },
    );
    return {
      ...woven.graph,
      diagnostics: [...(woven.graph.diagnostics ?? []), ...woven.diagnostics],
    };
  };

  const loadCliCatalog = async (autoDiscover: boolean): Promise<DataCatalogDocument | undefined> => {
    const projectRoot = dirname(compileDefaults.outDir) === compileDefaults.rootDir
      ? compileDefaults.rootDir
      : dirname(compileDefaults.rootDir);
    let candidatePath: string | undefined;
    if (compileDefaults.zmodel) {
      candidatePath = isAbsolute(compileDefaults.zmodel)
        ? compileDefaults.zmodel
        : resolve(projectRoot, compileDefaults.zmodel);
    } else if (autoDiscover) {
      for (const rel of ["schema.zmodel", "zenstack/schema.zmodel", "prisma/schema.zmodel"]) {
        const probe = resolve(projectRoot, rel);
        if (existsSync(probe)) {
          candidatePath = probe;
          break;
        }
      }
    }
    if (!candidatePath || !existsSync(candidatePath)) return undefined;
    const source = await readFile(candidatePath, "utf8");
    const relPath = relative(projectRoot, candidatePath).replaceAll("\\", "/") || "schema.zmodel";
    return compileDataCatalog({
      source,
      schemaPath: relPath.startsWith("..") ? "schema.zmodel" : relPath,
      restExecution: "postrust",
      emitRestTypes: true,
    });
  };

  if (deliveryCommand) {
    let delivery: unknown = loadedConfig.delivery;
    if (deliveryPath !== undefined) {
      try {
        delivery = JSON.parse(await readFile(resolve(process.cwd(), deliveryPath), "utf8"));
      } catch {
        throw new DeliveryConfigurationError();
      }
    }
    if (command === "build-delivery") {
      const result = await buildDeliveryProject(compileDefaults, delivery);
      console.log(json ? JSON.stringify(result, null, 2) : result.ok
        ? `Local delivery artifacts built. Changed: ${result.changedTargets.join(", ") || "-"}. Unchanged: ${result.unchangedTargets.join(", ") || "-"}. No deployment performed.`
        : result.diagnostics.map((item) => `${item.code}: ${item.message}\n${item.suggestion ?? ""}`).join("\n"));
      if (!result.ok) process.exitCode = 1;
    } else {
      const result = await planDeliveryProject(compileDefaults, delivery);
      console.log(json ? JSON.stringify(result, null, 2) : formatDeliveryPlan(result));
      if (!result.ok) process.exitCode = 1;
    }
  } else if (command === "graphql-schema") {
    if (!projectUrl) throw new Error("graphql-schema requires --url with an explicit project URL");
    if (!compileDefaults.graphql) throw new Error("graphql-schema requires graphql configuration");
    const credential = (name: string | undefined): string | undefined => {
      if (!name) return undefined;
      const value = process.env[name];
      if (!value) throw new Error(`Required environment variable ${name} is empty`);
      return value;
    };
    const publishableKey = credential(keyEnv);
    const accessToken = credential(tokenEnv);
    const result = await pullGraphqlSchema({
      url: projectUrl,
      output: compileDefaults.graphql.schema,
      ...(publishableKey === undefined ? {} : { publishableKey }),
      ...(accessToken === undefined ? {} : { accessToken }),
      check: checkSchema,
    });
    console.log(json ? JSON.stringify({ ok: result.upToDate, ...result }, null, 2)
      : result.written ? `GraphQL schema written: ${result.path}`
      : result.upToDate ? `GraphQL schema matches: ${result.path}`
      : `GraphQL schema drift: ${result.path}. Export the role-scoped snapshot and compile before promotion.`);
    if (!result.upToDate) process.exit(1);
  } else if (command === "migration-assess") {
    if (baselineGitRef !== undefined && baselineOpenApi !== undefined) {
      throw new Error("migration-assess accepts either --baseline-ref or --baseline-openapi, not both");
    }
    const result = await assessMigration({
      projectDir: process.cwd(),
      compile: compileDefaults,
      ...(baselineGitRef === undefined ? {} : { baselineGitRef }),
      ...(baselineOpenApi === undefined ? {} : { baselineOpenApiPath: baselineOpenApi }),
      ...(currentOpenApi === undefined ? {} : { currentOpenApiPath: currentOpenApi }),
      renderMode,
    });
    console.log(json ? JSON.stringify(result, null, 2) : formatMigrationAssessment(result));
    if (result.status === "breaking" || result.status === "unsupported") process.exitCode = 1;
  } else if (command === "fix") {
    if (!query) throw new Error("fix requires a JSON file containing one DiagnosticFix");
    const input = JSON.parse(await readFile(resolve(process.cwd(), query), "utf8"));
    const envelope = input && typeof input === "object" && "fix" in input;
    if (envelope && (typeof input.expectedSourceHash !== "string" || !/^[a-f0-9]{64}$/.test(input.expectedSourceHash))) {
      throw new Error("Editor fix requires the source hash from its validated preview");
    }
    const result = await applyDiagnosticFix(envelope ? input.fix : input, {
      rootDir: resolvedRoot, dryRun,
      ...(envelope ? { expectedSourceHash: input.expectedSourceHash } : {}),
    });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } else if (command === "diagnostics") {
    const result = await checkProject(compileDefaults);
    if (sarifOutPath) {
      const sarifText = serializeSarifReport(await createSarifReportWithFixes(result.diagnostics, { rootDir: resolvedRoot }));
      if (sarifOutPath === "-") {
        process.stdout.write(sarifText);
        return;
      }
      const absSarif = resolve(process.cwd(), sarifOutPath);
      await mkdir(dirname(absSarif), { recursive: true });
      await writeFile(absSarif, sarifText, "utf8");
    }
    console.log(JSON.stringify({
      report: createDiagnosticReport(result.diagnostics),
      diagnostics: toEditorDiagnostics(result.diagnostics),
      actions: await createEditorCodeActions(result.diagnostics, { rootDir: resolvedRoot }),
    }, null, 2));
  } else if (command === "compile") {
    if (vcsClean) {
      const projectDir = dirname(resolvedOut) === resolvedRoot ? resolvedRoot : dirname(resolvedRoot);
      const vcsCheck = verifyVcsCleanSourceTree(projectDir);
      if (!vcsCheck.ok) {
        if (json) {
          console.log(JSON.stringify({ ok: false, vcsClean: false, modifiedTrackedFiles: vcsCheck.modifiedTrackedFiles }, null, 2));
        } else {
          console.error(`Hermetic VCS check failed (--vcs-clean / FailOnChange): ${vcsCheck.modifiedTrackedFiles.length} tracked file(s) modified:\n${vcsCheck.modifiedTrackedFiles.map((f) => `  - ${f}`).join("\n")}`);
        }
        process.exit(1);
      }
    }
    const result = await compileProject(compileDefaults);
    if (sarifOutPath) {
      const sarifText = serializeSarifReport(await createSarifReportWithFixes(result.diagnostics, { rootDir: resolvedRoot }));
      if (sarifOutPath !== "-") {
        const absSarif = resolve(process.cwd(), sarifOutPath);
        await mkdir(dirname(absSarif), { recursive: true });
        await writeFile(absSarif, sarifText, "utf8");
      }
    }

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    if (json) {
      console.log(JSON.stringify({
        ok: errors.length === 0,
        diagnostics: result.diagnostics,
        written: result.written,
        stats: result.stats,
      }, null, 2));
    } else {
      printDiagnostics(result.diagnostics);
    }
    if (errors.length > 0) {
      if (!json) console.error(`\nCompilation failed with ${errors.length} error(s).`);
      process.exit(1);
    }

    if (!json) {
      console.log(`\nCompilation succeeded. Generated artifacts:\n${result.written.map((f) => `  - ${f}`).join("\n")}`);
    }
  } else if (command === "check") {
    if (vcsClean) {
      const projectDir = dirname(resolvedOut) === resolvedRoot ? resolvedRoot : dirname(resolvedRoot);
      const vcsCheck = verifyVcsCleanSourceTree(projectDir);
      if (!vcsCheck.ok) {
        if (json) {
          console.log(JSON.stringify({ ok: false, vcsClean: false, modifiedTrackedFiles: vcsCheck.modifiedTrackedFiles }, null, 2));
        } else {
          console.error(`Hermetic VCS check failed (--vcs-clean / FailOnChange): ${vcsCheck.modifiedTrackedFiles.length} tracked file(s) modified:\n${vcsCheck.modifiedTrackedFiles.map((f) => `  - ${f}`).join("\n")}`);
        }
        process.exit(1);
      }
    }
    const result = await checkProject(compileDefaults);
    if (sarifOutPath) {
      const sarifText = serializeSarifReport(await createSarifReportWithFixes(result.diagnostics, { rootDir: resolvedRoot }));
      if (sarifOutPath !== "-") {
        const absSarif = resolve(process.cwd(), sarifOutPath);
        await mkdir(dirname(absSarif), { recursive: true });
        await writeFile(absSarif, sarifText, "utf8");
      }
    }

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    if (json) {
      console.log(JSON.stringify({
        ok: errors.length === 0 && result.upToDate,
        upToDate: result.upToDate,
        mismatches: result.mismatches,
        diagnostics: result.diagnostics,
      }, null, 2));
    } else {
      printDiagnostics(result.diagnostics);
    }
    if (errors.length > 0) {
      if (!json) console.error(`\nGovernance checks failed with ${errors.length} error(s).`);
      process.exit(1);
    }

    if (!result.upToDate) {
      if (!json) {
        console.error("\nArtifact drift detected:");
        for (const mismatch of result.mismatches) {
          console.error(`  - ${mismatch}`);
        }
        console.error("Run the compile command and commit the updated generated artifacts.");
      }
      process.exit(1);
    }

    if (!json) console.log("Artifact check passed: disk files match compiler output with no drift.");
  } else if (command === "dev") {
    const handle = watchProject({
      ...compileDefaults,
      debounceMs,
      onEvent: (event) => {
        if (event.type === "compile-start") {
          console.log(event.initial ? "\nInitial compilation..." : "\nSource change detected; compiling...");
          return;
        }
        printDiagnostics(event.diagnostics);
        if (event.type === "compile-error") {
          console.error(`Compilation failed; keeping the last successful artifacts (${event.durationMs}ms).`);
        } else {
          const cache = event.stats?.cacheHit ? "cache hit" : "recompiled";
          const affected = event.stats?.affectedModules?.length
            ? `; affected modules: ${event.stats.affectedModules.join(", ")}`
            : "";
          console.log(`Compilation succeeded in ${event.durationMs}ms (${cache}${affected}).`);
        }
      },
    });

    const close = async (): Promise<void> => {
      await handle.close();
      process.exit(0);
    };
    process.once("SIGINT", () => void close());
    process.once("SIGTERM", () => void close());
    await handle.ready;
    await new Promise<void>(() => undefined);
  } else if (command === "graph") {
    const graph = await analyzeWovenCliGraph();
    if (json) console.log(JSON.stringify(graph, null, 2));
    else console.log(formatGraph(graph));
  } else if (command === "health-graph") {
    const graph = await analyzeProject(resolvedRoot);
    const health = buildHealthCheckGraph(graph);
    if (json) console.log(JSON.stringify(health, null, 2));
    else {
      console.log(`Health probes (${health.livePath}, ${health.readyPath}):`);
      for (const item of health.indicators) {
        console.log(`  - ${item.id} (${item.critical ? "critical" : "non-critical"}, timeout=${item.timeoutMs}ms)`);
      }
    }
  } else if (command === "explain") {
    if (!query) {
      console.error("Error: explain requires a module, provider, or external token name");
      process.exit(1);
    }
    try {
      const graph = await analyzeWovenCliGraph();
      const explanation = explainGraph(graph, query);
      if (json) console.log(JSON.stringify({ subject: query, explanation }, null, 2));
      else console.log(explanation);
    } catch (error) {
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  } else if (command === "dev-context") {
    const graph = await analyzeWovenCliGraph();
    const context = createApplicationDevelopmentContext(graph);
    if (json) console.log(JSON.stringify(context, null, 2));
    else console.log(formatApplicationDevelopmentContext(context));
  } else if (command === "environment-bindings") {
    if (!bindingEnvironment) {
      console.error("Error: environment-bindings requires --environment");
      process.exitCode = 1;
      return;
    }
    // An explicit source/project root must not pick up another workspace's bindings.
    // Without an explicit root, retain the documented project-CWD default.
    const file = resolve(rootDir ? resolve(process.cwd(), rootDir) : process.cwd(),
      bindingsFile ?? "supacloud.environments.json");
    try {
      const document = await readEnvironmentBindingsFile(file);
      const graph = await analyzeProject(resolvedRoot);
      if (bindingProfile) {
        const result = resolveRuntimeBindings(graph, document, bindingEnvironment, bindingProfile);
        if (json) console.log(JSON.stringify({ ...result.projection, diagnostics: result.diagnostics }, null, 2));
        else console.log(formatRuntimeBindings(result));
        if (result.diagnostics.length > 0) process.exitCode = 1;
      } else {
        const result = resolveEnvironmentBindings(graph, document, bindingEnvironment);
        if (json) console.log(JSON.stringify({ ...result.projection, diagnostics: result.diagnostics }, null, 2));
        else console.log(formatEnvironmentBindings(result));
        if (result.diagnostics.length > 0) process.exitCode = 1;
      }
      if (graph.diagnostics?.some(item => item.severity === "error")) process.exitCode = 1;
    } catch (error) {
      // Configuration can contain accidental credentials: never print parser/IO bodies.
      console.error(`Error: ${error instanceof EnvironmentBindingError ? error.code : "ENVIRONMENT_BINDINGS_INVALID"}`);
      process.exitCode = 1;
    }
  } else if (command === "context") {
    if (!query) {
      console.error("Error: context requires a module or owned symbol name");
      process.exitCode = 1;
      process.exit(1);
    }
    try {
      const result = await checkProject(compileDefaults);
      if (executionEventsPath && executionRequestId) {
        const pack = createExecutionContextPack({ ...result.graph, diagnostics: result.diagnostics }, query,
          await readExecutionMetadata(resolve(process.cwd(), executionEventsPath)), executionRequestId);
        console.log(JSON.stringify(pack, null, 2));
        return;
      }
      const pack = createContextPack({ ...result.graph, diagnostics: result.diagnostics }, query);
      if (json) {
        console.log(JSON.stringify(pack, null, 2));
      } else {
        console.log([
          `CONTEXT ${pack.subject}`,
          `  modules: ${pack.modules.map((module) => module.name).join(", ") || "-"}`,
          `  files: ${pack.files.join(", ") || "-"}`,
          `  external tokens: ${pack.externalTokens.join(", ") || "-"}`,
          `  imports: ${pack.relatedModules.imports.join(", ") || "-"}`,
          `  imported by: ${pack.relatedModules.importedBy.join(", ") || "-"}`,
          `  semantic hash: ${pack.semantic.hash}`,
          ...(pack.graphql ? [
            `  graphql schema: ${pack.graphql.schema}`,
            `  graphql queries: ${pack.graphql.operations.map((operation) => operation.name).join(", ") || "-"}`,
          ] : []),
          ...pack.executionPlans.map((plan) => `  execution ${plan.name}: ${plan.stages.join(" -> ")}`),
          ...pack.diagnostics.map((diagnostic) => `  ${diagnostic.code}: ${diagnostic.message}`),
        ].join("\n"));
      }
    } catch (error) {
      if (json) {
        console.log(JSON.stringify({
          ok: false,
          error: executionEventsPath
            ? (error instanceof ExecutionContextError ? error.code : "EXECUTION_CONTEXT_UNAVAILABLE")
            : error instanceof Error ? error.message : String(error),
        }, null, 2));
      } else {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      }
      process.exit(1);
    }
  } else if (command === "aot") {
    try {
      const [graph, catalog] = await Promise.all([
        analyzeWovenCliGraph(),
        loadCliCatalog(true),
      ]);
      const report = inspectAotTrustReport(graph, {
        ...(catalog === undefined ? {} : { catalog }),
        ...(query === undefined ? {} : { target: query }),
      });
      if (json) console.log(JSON.stringify(report, null, 2));
      else console.log(formatAotTrustReportText(report));
    } catch (error) {
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  } else if (command === "aspects") {
    try {
      if (!aspectMaterialize && !aspectIntrospect && !dryRun) {
        throw new Error("aspects --write requires --materialize or --introspect");
      }
      const projectDir = dirname(resolvedOut) === resolvedRoot ? resolvedRoot : dirname(resolvedRoot);
      if (aspectWorkspace) {
        const wsReport = await aggregateWorkspaceAspectIntrospection({
          workspaceDir: projectDir,
          ...(query !== undefined ? { filter: { target: query } } : {}),
        });
        if (!dryRun) {
          const aiDir = resolve(projectDir, ".supacloud");
          await mkdir(aiDir, { recursive: true });
          await writeFile(resolve(aiDir, "workspace.aspects.introspection.json"), `${JSON.stringify(wsReport, null, 2)}\n`, "utf8");
        }
        if (json) {
          console.log(JSON.stringify(wsReport, null, 2));
        } else {
          console.log(formatWorkspaceAspectIntrospectionText(wsReport));
        }
      } else if (aspectIntrospect) {
        const graph = await analyzeWovenCliGraph();
        const manifest = buildAspectIntrospectionManifest(
          graph,
          compileDefaults.contracts ? { contracts: compileDefaults.contracts } : {},
        );
        if (!dryRun) {
          const aiDir = resolve(projectDir, ".supacloud");
          await mkdir(aiDir, { recursive: true });
          await writeFile(resolve(aiDir, "aspects.introspection.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
        }
        if (json) {
          const payload = query === undefined
            ? manifest
            : { ...manifest, targets: queryAspectIntrospectionManifest(manifest, { target: query }) };
          console.log(JSON.stringify(payload, null, 2));
        } else {
          console.log(formatAspectIntrospectionText(manifest, query === undefined ? {} : { target: query }));
        }
      } else if (aspectMaterialize) {
        const result = await materializeProjectAspects({
          rootDir: resolvedRoot,
          projectDir,
          outDir: resolvedOut,
          ...(compileDefaults.defaultAspects ? { defaultAspects: compileDefaults.defaultAspects } : {}),
          ...(compileDefaults.aspectPolicies ? { aspectPolicies: compileDefaults.aspectPolicies } : {}),
          ...(compileDefaults.aspectRules ? { aspectRules: compileDefaults.aspectRules } : {}),
          ...(compileDefaults.fabrics ? { fabrics: compileDefaults.fabrics } : {}),
          ...(compileDefaults.contracts ? { contracts: compileDefaults.contracts } : {}),
          dryRun,
          stripConfigPolicies: stripConfig,
        });
        if (json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          const changedFiles = result.files.filter((f) => f.changed);
          console.log(
            `${result.dryRun ? "[dry-run] " : ""}materialized ${result.operationsMaterialized} operation(s) across ${changedFiles.length} file(s)`,
          );
          for (const f of changedFiles) {
            if (f.unifiedDiff) console.log(`\n${f.unifiedDiff}`);
          }
        }
      } else {
        const graph = await analyzeWovenCliGraph();
        if (aspectHtmlOutPath) {
          const html = renderAspectHtmlReport(graph, {
            ...(query === undefined ? {} : { target: query }),
            ...(compileDefaults.contracts ? { contracts: compileDefaults.contracts } : {}),
          });
          if (aspectHtmlOutPath === "-") {
            process.stdout.write(html);
            return;
          }
          const absHtml = resolve(process.cwd(), aspectHtmlOutPath);
          await mkdir(dirname(absHtml), { recursive: true });
          await writeFile(absHtml, html, "utf8");
          if (!aspectDiff) {
            if (json) console.log(JSON.stringify({ ok: true, htmlPath: absHtml }, null, 2));
            else console.log(`Static HTML aspect weaving report written: ${absHtml}`);
            return;
          }
        }
        if (aspectDiff) {
          const report = renderAspectDiffPreview(graph, query === undefined ? {} : { target: query });
          if (json) console.log(JSON.stringify(report, null, 2));
          else if (aspectAde) console.log(formatAspectAdeReviewMarkdown(report));
          else console.log(formatAspectDiffText(report));
        } else {
          const loweredPolicies = compileDefaults.fabrics
            ? lowerFabricsConfig(compileDefaults.fabrics).aspectPolicies
            : [];
          const seenPolicyIds = new Set((compileDefaults.aspectPolicies ?? []).map((p) => p.id));
          const effectivePolicies = [
            ...(compileDefaults.aspectPolicies ?? []),
            ...loweredPolicies.filter((p) => !seenPolicyIds.has(p.id)),
          ];
          const hasPolicies = compileDefaults.aspectPolicies !== undefined || compileDefaults.fabrics !== undefined;
          const report = inspectApplicationAspects(
            graph,
            {
              ...(compileDefaults.defaultAspects ? { defaultAspects: compileDefaults.defaultAspects } : {}),
              ...(hasPolicies ? { aspectPolicies: effectivePolicies } : {}),
            },
            query,
          );
          if (json) console.log(JSON.stringify(report, null, 2));
          else console.log(formatAspectInspectionText(report));
        }
      }
    } catch (error) {
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  } else if (command === "lens") {
    try {
      const result = await checkProject(compileDefaults);
      const snapshot = await createProjectSemanticSnapshot(result.graph, compileDefaults.rootDir, compileDefaults.outDir);
      const lens = createSemanticLens({ ...result.graph, diagnostics: result.diagnostics }, query, { snapshot, detail });
      const output = { ...lens, diagnostics: result.diagnostics };
      if (json) console.log(JSON.stringify(output, null, 2));
      else {
        console.log(`LENS ${query ?? "application"} ${lens.snapshot.semanticHash}`);
        for (const item of lens.nodes) console.log(`  ${item.kind} ${item.id} ${item.hash}`);
        for (const conflict of lens.conflicts) console.log(`  ${conflict.severity.toUpperCase()} ${conflict.code}: ${conflict.message}`);
      }
    } catch (error) {
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  } else {
    const doctorCompileOptions = productionDoctor
      ? {
          ...compileDefaults,
          strict: strict ?? true,
          strictDeprecations: strictDeprecations ?? true,
        }
      : compileDefaults;
    const [result, catalog] = await Promise.all([
      checkProject(doctorCompileOptions),
      loadCliCatalog(false),
    ]);
    const doctor = doctorProject(
      resolvedRoot,
      resolvedOut,
      result.graph,
      result.upToDate,
      result.diagnostics,
      {
        ...(catalog ? { catalog } : {}),
        ...(productionDoctor
          ? {
              production: true,
              strict: doctorCompileOptions.strict ?? true,
              ...(loadedConfig.governance ? { governance: loadedConfig.governance } : {}),
              ...(compileDefaults.aotProfile ? { aotProfile: compileDefaults.aotProfile } : {}),
            }
          : {}),
      },
    );
    if (json) {
      console.log(JSON.stringify(doctor, null, 2));
    } else {
      for (const check of doctor.checks) console.log(formatDoctorCheck(check));
      printDiagnostics(doctor.diagnostics ?? []);
    }
    if (doctor.errors > 0) process.exit(1);
  }
}

function printDiagnostics(diagnostics: Diagnostic[]): void {
  for (const diag of diagnostics) {
    const loc = diag.file ? ` ${diag.file}${diag.line ? `:${diag.line}` : ""}` : "";
    const log = diag.severity === "error" ? console.error : console.warn;
    log(`[${diag.severity}] ${diag.code}${loc}: ${diag.message}`);
    if (diag.suggestion) {
      console.log(`  Hint: ${diag.suggestion}`);
    }
  }
}

run().catch((err: unknown) => {
  if (process.argv[2] === "environment-bindings") {
    console.error(`Error: ${err instanceof EnvironmentBindingError ? err.code : "ENVIRONMENT_BINDINGS_INVALID"}`);
    process.exitCode = 1;
    return;
  }
  if (process.argv[2] === "openapi-diff" || process.argv[2] === "openapi-export" || err instanceof OpenApiDocumentError) {
    const diagnostic = {
      severity: "error" as const,
      code: err instanceof OpenApiDocumentError
        ? err.code
        : process.argv[2] === "openapi-export" ? "openapi-export-failed" : "openapi-diff-failed",
      message: err instanceof OpenApiDocumentError
        ? err.message
        : process.argv[2] === "openapi-export"
          ? "OpenAPI export requires a generated module and a writable JSON output path."
          : "OpenAPI diff requires exactly two valid JSON documents.",
    };
    const result = { ok: false, breaking: [], changes: [], diagnostics: [diagnostic] };
    if (process.argv.slice(2).includes("--json")) console.log(JSON.stringify(result, null, 2));
    else console.error(`${diagnostic.code}: ${diagnostic.message}`);
    process.exitCode = 1;
    return;
  }
  if (process.argv[2] === "plan" || process.argv[2] === "build-delivery" || err instanceof DeliveryConfigurationError) {
    const result = {
      ok: false, written: [],
      ...(process.argv[2] === "build-delivery" ? { manifest: null, bundledTargets: [] } : { plan: null }),
      diagnostics: [{
        severity: "error",
        code: err instanceof DeliveryConfigurationError ? err.code : "delivery-planning-failed",
        message: err instanceof DeliveryConfigurationError ? err.message
          : "Planning failed. Check source/configuration paths and supported plan arguments.",
      }],
    };
    console.log(process.argv.slice(2).includes("--json") ? JSON.stringify(result, null, 2)
      : result.diagnostics.map((item) => `${item.code}: ${item.message}`).join("\n"));
    process.exitCode = 1;
    return;
  }
  if (err instanceof GraphqlConfigurationError) {
    const diagnostic: Diagnostic = {
      code: err.code,
      severity: "error",
      message: err.message,
      suggestion: "Configure a local role-scoped snapshot exported by graphql-schema; author only queries and fragments.",
    };
    if (process.argv.slice(2).includes("--json")) {
      console.log(JSON.stringify({ ok: false, diagnostics: [diagnostic], written: [] }, null, 2));
    } else {
      printDiagnostics([diagnostic]);
    }
    process.exit(1);
  }
  console.error("Unhandled error:", err);
  process.exit(1);
});
