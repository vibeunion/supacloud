import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StreamMessageReader, StreamMessageWriter, type Message } from "vscode-jsonrpc/node";
import { emitHybridSearchProjection, emitModelTriggers, emitOutboxProjection, emitPolicyRls, emitSoftDeleteProjection, PolicyRlsError } from "@supacloud/db";
import { analyzeProject } from "./analyze";
import { formatAspectAdeReviewMarkdown, formatAspectDiffText, renderAspectDiffPreview } from "./aspect-diff";
import { scanAspectImmutability, scanUnusedProjectStaticAspects } from "./aspect-immutability";
import { lintArchitectureRules, type SourceTextFile } from "./architecture-governance";
import { classifyAspectPipelineExecutionMode } from "./aspect-testing";
import { computeApplicationCodeMetrics } from "./code-metrics";
import { compileOptionsFromConfig, loadSupacloudConfig, lowerControllerFabricsFromGraph, lowerModuleFabricsFromGraph } from "./config";
import { compileSupaCloudMappedArtifact } from "./content-mapper";
import { collectEffectiveContractSpecs, renderContractsModule, validateContractsAgainstGraph } from "./contract-codegen";
import { parseDataCatalogDocument, type DataCatalogDocument } from "./data-catalog";
import { lintAspectUsage, lintEffectErrorExhaustiveness, lintSqlAgainstCatalog } from "./deep-diagnostics";
import { resolveDefaultAspects } from "./default-aspects";
import { canonical } from "./delivery-files";
import { applyDiagnosticSuppressions, graphHasDiagnosticSuppressions } from "./diagnostic-suppressions";
import { createEditorCodeActions, toEditorDiagnostics } from "./diagnostics";
import { applyDiagnosticFix } from "./fixes";
import { createDependencyGraphCache } from "./incremental";
import { createExecutionPlans, explainGraph } from "./inspect";
import { validateInfraDeepGovernance } from "./infra-governance";
import { runLspAspectDivorcePreview, runLspFalsificationInspection } from "./lsp-migration-actions";
import { resolveOperationRebacInspection, validateRebacZModelCatalog } from "./rebac-governance";
import { evaluateLinqAccessPlanIndexes, lintRlsIndexes } from "./rls-index-lint";
import type { RustLinqTableAccessPathDto } from "./rust-ast-engine";
import type { ApplicationGraph, CompileOptions, DependencyGraphCache, Diagnostic, StaticAspectJsonValue } from "./types";
import { joinRoutePaths } from "./util";
import { validateGraph } from "./validate";

const ZMODEL_META_COMPLETIONS: ReadonlyArray<{ readonly label: string; readonly detail: string; readonly insertText: string }> = [
  {
    label: "@@fsm(field: ..., transitions: [...])",
    detail: "First-class typed 3-tier Finite State Machine (PG trigger + fsm.ts + UI Catalog)",
    insertText: '@@fsm(field: "status", transitions: ["draft->submitted", "submitted->approved|rejected"])',
  },
  {
    label: "@@hybridSearch(fields: [...], dim: ...)",
    detail: "First-class typed pgvector + FTS Reciprocal Rank Fusion RPC & indexes",
    insertText: '@@hybridSearch(fields: ["title", "content"], dim: 1536, ftsConfig: "simple")',
  },
  {
    label: "@@outbox(queue: ..., events: [...])",
    detail: "First-class typed Transactional CloudEvents 1.0 outbox trigger + pgmq queue",
    insertText: '@@outbox(queue: "domain_events", events: ["insert", "update"])',
  },
  {
    label: "@@softDelete(field: ...)",
    detail: "First-class typed RESTRICTIVE SELECT active-row filter + soft_delete / restore RPCs",
    insertText: '@@softDelete(field: "deletedAt")',
  },
  {
    label: "@@optimisticLock(mode: ...)",
    detail: "First-class typed monotonic version concurrency guard BEFORE UPDATE trigger",
    insertText: '@@optimisticLock(mode: "strict")',
  },
  {
    label: "@@audit()",
    detail: "First-class typed append-only supacloud_audit_logs trigger with automatic @pii masking",
    insertText: "@@audit()",
  },
  {
    label: "@@realtime(mode: ..., channel: ...)",
    detail: "First-class typed supabase_realtime publication + topic RLS",
    insertText: '@@realtime(mode: "full", channel: "tenant:{auth.tenantId}:items")',
  },
  {
    label: "@@rlsSql()",
    detail: "First-class typed composite db/policies/<table>.sql RLS escape hatch",
    insertText: "@@rlsSql()",
  },
  {
    label: '@@meta("supacloud:transitions", ...)',
    detail: "Declarative 3-tier Finite State Machine (PG trigger + fsm.ts + UI Catalog)",
    insertText: '@@meta("supacloud:transitions", "status: draft->submitted, submitted->approved|rejected")',
  },
  {
    label: '@@meta("supacloud:hybridSearch", ...)',
    detail: "Declarative pgvector + FTS Reciprocal Rank Fusion RPC & indexes",
    insertText: '@@meta("supacloud:hybridSearch", "fields=title,content;dim=1536")',
  },
  {
    label: '@@meta("supacloud:outbox", ...)',
    detail: "Transactional CloudEvents 1.0 outbox trigger + pgmq queue",
    insertText: '@@meta("supacloud:outbox", "queue=domain_events;events=insert,update")',
  },
  {
    label: '@@meta("supacloud:softDelete", ...)',
    detail: "RESTRICTIVE SELECT active-row filter + soft_delete / restore RPCs",
    insertText: '@@meta("supacloud:softDelete", "deletedAt")',
  },
  {
    label: '@@meta("supacloud:approval", ...)',
    detail: "@supacloud/approval XState-compatible durable approval definition",
    insertText: '@@meta("supacloud:approval", "key=default;version=v1;events=submit:draft->submitted,approve:submitted->approved")',
  },
  {
    label: '@@meta("supacloud:optimisticLock", "true")',
    detail: "Monotonic version concurrency guard BEFORE UPDATE trigger",
    insertText: '@@meta("supacloud:optimisticLock", "true")',
  },
  {
    label: '@@meta("supacloud:audit", "true")',
    detail: "Append-only supacloud_audit_logs trigger with automatic @pii masking",
    insertText: '@@meta("supacloud:audit", "true")',
  },
  {
    label: '@@meta("supacloud:realtime", "full")',
    detail: "supabase_realtime publication + REPLICA IDENTITY FULL",
    insertText: '@@meta("supacloud:realtime", "full")',
  },
  {
    label: '@@meta("supacloud:realtimeChannel", ...)',
    detail: "realtime.messages topic-level RLS policy",
    insertText: '@@meta("supacloud:realtimeChannel", "tenant:{auth.tenantId}:items")',
  },
  {
    label: '@@meta("supacloud:rls", "sql")',
    detail: "Composite db/policies/<table>.sql RLS escape hatch",
    insertText: '@@meta("supacloud:rls", "sql")',
  },
  {
    label: '/// @ui.label("...")',
    detail: "UI Catalog field or model display label",
    insertText: '/// @ui.label("Display Label")',
  },
  {
    label: '/// @ui.i18n("zh-CN:..., en-US:...")',
    detail: "Bilingual i18n dictionary label override",
    insertText: '/// @ui.i18n("zh-CN:中文名, en-US:English Label")',
  },
  {
    label: '/// @ui.badge("...")',
    detail: "UI Catalog enum status badge tones",
    insertText: '/// @ui.badge("draft:neutral, submitted:info, approved:success, rejected:danger")',
  },
  {
    label: '/// @pii.mask("email")',
    detail: "Zero-reflection PII email redactor + audit/outbox [REDACTED] mask",
    insertText: '/// @pii.mask("email")',
  },
  {
    label: '/// @pii.mask("phone")',
    detail: "Zero-reflection PII phone redactor + audit/outbox [REDACTED] mask",
    insertText: '/// @pii.mask("phone")',
  },
];

function findEnclosingZModelName(text: string, lineIndex: number): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = Math.min(lineIndex, lines.length - 1); i >= 0; i -= 1) {
    const m = /^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(lines[i]!);
    if (m) return m[1]!;
    if (i < lineIndex && /^\s*\}\s*$/.test(lines[i]!)) break;
  }
  return null;
}

export interface JsonRpcRequest {
  readonly jsonrpc?: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: unknown;
}

export interface LspAnalysisResult {
  readonly rootDir?: string;
  readonly graph: ApplicationGraph;
  readonly diagnostics: Diagnostic[];
}

export interface SupaCloudLanguageServerOptions {
  readonly rootDir?: string;
  readonly onNotification?: (notification: JsonRpcNotification) => void;
  readonly analyze?: (rootDir: string, unsavedBuffers?: ReadonlyMap<string, string>) => Promise<LspAnalysisResult>;
}

function uriToPath(uri: string): string {
  if (uri.startsWith("file://")) {
    return fileURLToPath(uri);
  }
  return resolve(uri);
}

function pathToUri(filePath: string): string {
  return pathToFileURL(resolve(filePath)).toString();
}

const EXPLICIT_PROJECT_CONFIG_NAMES = [
  "supacloud.config.ts",
  "supacloud.config.mts",
  "supacloud.config.js",
  "supacloud.config.mjs",
] as const;

function findExplicitConfigDir(analyzeRoot: string): string | undefined {
  for (const dir of [analyzeRoot, dirname(analyzeRoot)]) {
    if (EXPLICIT_PROJECT_CONFIG_NAMES.some((name) => existsSync(resolve(dir, name)))) {
      return dir;
    }
  }
  return undefined;
}

function resolveLspDiagnosticPath(baseRoot: string, diagFile: string): string {
  if ((EXPLICIT_PROJECT_CONFIG_NAMES as readonly string[]).includes(diagFile)) {
    const inBase = resolve(baseRoot, diagFile);
    if (existsSync(inBase)) return inBase;
    const inParent = resolve(dirname(baseRoot), diagFile);
    if (existsSync(inParent)) return inParent;
  }
  return resolve(baseRoot, diagFile);
}

function inferProjectRoot(filePath: string, fallbackRoot: string): string {
  let cursor = dirname(resolve(filePath));
  while (cursor.length > 1) {
    if (
      EXPLICIT_PROJECT_CONFIG_NAMES.some((name) => existsSync(resolve(cursor, name)))
      || existsSync(resolve(cursor, "supacloud.config.json"))
      || existsSync(resolve(cursor, "package.json"))
    ) {
      const srcDir = resolve(cursor, "src");
      return existsSync(srcDir) ? srcDir : cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return fallbackRoot;
}

function extractWordAt(text: string, line: number, character: number): string | null {
  const lines = text.split(/\r?\n/);
  const row = lines[line];
  if (!row) return null;
  let start = character;
  let end = character;
  while (start > 0 && /[A-Za-z0-9_$]/.test(row[start - 1]!)) start -= 1;
  while (end < row.length && /[A-Za-z0-9_$]/.test(row[end]!)) end += 1;
  const word = row.slice(start, end).trim();
  return word || null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findDeclarationLines(text: string): Array<{
  line: number;
  endChar: number;
  decorator: string;
  symbol: string;
  ownerClass?: string;
  routePath?: string;
}> {
  const results: Array<{
    line: number;
    endChar: number;
    decorator: string;
    symbol: string;
    ownerClass?: string;
    routePath?: string;
  }> = [];
  const lines = text.split(/\r?\n/);
  let currentControllerClass: string | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    const decMatch = trimmed.match(/^@(Module|Controller|Command|Job|Injectable)\b/);
    if (decMatch) {
      for (let look = i; look < Math.min(lines.length, i + 12); look += 1) {
        const clsMatch = lines[look]!.match(/\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/);
        if (clsMatch) {
          if (decMatch[1] === "Controller") currentControllerClass = clsMatch[1]!;
          results.push({
            line: i,
            endChar: lines[i]!.length,
            decorator: decMatch[1]!,
            symbol: clsMatch[1]!,
          });
          break;
        }
      }
      continue;
    }
    const routeMatch = trimmed.match(/^@(Get|Post|Put|Patch|Delete|Head|Options|Sse|Ndjson)\(\s*(?:["']([^"']*)["'])?/);
    if (routeMatch && currentControllerClass) {
      for (let look = i + 1; look < Math.min(lines.length, i + 8); look += 1) {
        const methodMatch = lines[look]!.trim().match(/^(?:(?:public|private|protected|async|override)\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
        if (methodMatch && !["if", "for", "while", "switch", "return", "constructor"].includes(methodMatch[1]!)) {
          results.push({
            line: i,
            endChar: lines[i]!.length,
            decorator: routeMatch[1]!,
            symbol: methodMatch[1]!,
            ownerClass: currentControllerClass,
            routePath: routeMatch[2] ?? "",
          });
          break;
        }
      }
    }
  }
  return results;
}

const BUILTIN_ASPECT_COMPLETIONS = [
  { label: "defineStaticAspect", detail: "@supacloud/app · Intrinsic metadata static aspect" },
  { label: "defineBoundaryAdvice", detail: "@supacloud/app · Result-preserving before/after/finally advice" },
  { label: "defineStaticAspectFactory", detail: "@supacloud/app · Compile-time parameterized static aspect factory" },
  { label: "defineInjectableAspect", detail: "@supacloud/app · Static DI-backed aspect" },
  { label: "defineInjectableAspectFactory", detail: "@supacloud/app · Compile-time parameterized static DI aspect factory" },
  { label: "defineModuleFabric", detail: "@supacloud/app · Colocated module importers/verify/weave fabric" },
  { label: "defineTransitiveModuleFabric", detail: "@supacloud/app · Transitive SDK/platform module fabric propagated to importers" },
  { label: "defineControllerFabric", detail: "@supacloud/app · Colocated controller verify/weave TypeFabric" },
  { label: "injectableReadCacheAspect", detail: "@supacloud/app/aspects · Static DI-backed [Cache] factory injecting READ_CACHE_STORE" },
  { label: "injectableCacheInvalidationAspect", detail: "@supacloud/app/aspects · Static DI-backed [InvalidateCache] factory injecting READ_CACHE_STORE" },
  { label: "injectableRateLimitAspect", detail: "@supacloud/app/aspects · Static DI-backed rate limiter injecting RATE_LIMIT_STORE" },
  { label: "injectableMetricsAspect", detail: "@supacloud/app/aspects · Static DI-backed metrics observer injecting METRICS_COLLECTOR" },
  { label: "READ_CACHE_STORE", detail: "@supacloud/app/aspects · Canonical InjectionToken<ReadCacheStore>" },
  { label: "RATE_LIMIT_STORE", detail: "@supacloud/app/aspects · Canonical InjectionToken<RateLimitStore>" },
  { label: "METRICS_COLLECTOR", detail: "@supacloud/app/aspects · Canonical InjectionToken<MetricsCollector>" },
  { label: "createOtelAspect", detail: "@supacloud/app/aspects · OTel span observer" },
  { label: "createRateLimitAspect", detail: "@supacloud/app/aspects · Fixed-window rate limiter" },
  { label: "createBulkheadAspect", detail: "@supacloud/app/aspects · Concurrency bulkhead" },
  { label: "createCircuitBreakerAspect", detail: "@supacloud/app/aspects · Circuit breaker" },
  { label: "createReadCacheAspect", detail: "@supacloud/app/aspects · GET/HEAD read-through cache" },
  { label: "createCacheInvalidationAspect", detail: "@supacloud/app/aspects · Post-execution cache invalidation" },
  { label: "createContractAspect", detail: "@supacloud/app/aspects · Precondition/postcondition contract guard" },
  { label: "createMetricsAspect", detail: "@supacloud/app/aspects · Operation counter, latency & in-flight metrics observer" },
  { label: "createRedactionAspect", detail: "@supacloud/app/aspects · Static PII field redaction" },
  { label: "createTimeoutAspect", detail: "@supacloud/app/aspects · Execution timeout budget" },
  { label: "createRoutePermissionAspect", detail: "@supacloud/app · Static ReBAC route permission guard (role=authz)" },
] as const;

const INLINE_CONTRACT_COMPLETIONS = [
  { label: "path", detail: "ContractFieldRuleSpec · Target dot-separated schema path" },
  { label: "phase", detail: "ContractFieldRuleSpec · 'precondition' | 'postcondition'" },
  { label: "required", detail: "ContractFieldRuleSpec · Reject null/undefined value" },
  { label: "notEmpty", detail: "ContractFieldRuleSpec · Reject empty string or empty array" },
  { label: "trimmed", detail: "ContractFieldRuleSpec · Require string === string.trim()" },
  { label: "positive", detail: "ContractFieldRuleSpec · Require finite number > 0" },
  { label: "nonNegative", detail: "ContractFieldRuleSpec · Require finite number >= 0" },
  { label: "min", detail: "ContractFieldRuleSpec · Minimum numeric bound" },
  { label: "max", detail: "ContractFieldRuleSpec · Maximum numeric bound" },
  { label: "email", detail: "ContractFieldRuleSpec · Valid email format" },
  { label: "uuid", detail: "ContractFieldRuleSpec · Valid RFC UUID format" },
  { label: "lessThanField", detail: "ContractFieldRuleSpec · Cross-field < relational invariant" },
  { label: "greaterThanField", detail: "ContractFieldRuleSpec · Cross-field > relational invariant" },
  { label: "equalsField", detail: "ContractFieldRuleSpec · Cross-field === equality invariant" },
  { label: "message", detail: "ContractFieldRuleSpec · Custom violation diagnostic message" },
] as const;

function formatLspAspectProvenance(item: {
  readonly name: string;
  readonly binding: string;
  readonly declaredBy: string;
  readonly policyId?: string;
  readonly fabricId?: string;
  readonly requiredBy?: string;
  readonly factoryArgs?: readonly StaticAspectJsonValue[];
}): string {
  const argsPart = item.factoryArgs !== undefined
    ? `(${item.factoryArgs.map((a) => canonical(a)).join(", ")})`
    : "";
  const baseOrigin = item.fabricId
    ? `${item.binding}/${item.declaredBy}:${item.fabricId}${item.policyId ? `(${item.policyId})` : ""}`
    : item.policyId
      ? `${item.binding}/${item.declaredBy}:${item.policyId}`
      : `${item.binding}/${item.declaredBy}`;
  const origin = item.requiredBy ? `${baseOrigin} <- ${item.requiredBy}` : baseOrigin;
  return `${item.name}${argsPart} (${origin})`;
}

/**
 * Renders a readable TypeScript preview of the static wrapper chain generated by
 * `@supacloud/compiler` for a Command, Module, Controller, or Job.
 */
export function renderExpandedStaticPipeline(graph: ApplicationGraph, subject: string): string {
  const plans = createExecutionPlans(graph);
  const lines: string[] = [
    `// Static AOP & DI Expansion Preview (zero runtime proxies/reflection)`,
    `// Subject: ${subject}`,
    ``,
  ];

  for (const mod of graph.modules) {
    const cmd = mod.commands.find((c) => c.className === subject || c.name === subject);
    if (cmd) {
      const plan = plans.find((p) => p.kind === "command" && p.name === cmd.name);
      const stages = plan?.stages ?? ["permission", "transaction", "idempotency", `${cmd.className}.execute`];
      const execMode = classifyAspectPipelineExecutionMode({
        kind: "command",
        moduleAspects: mod.aspects,
        targetAspects: cmd.aspects,
      });
      const allCmdAspects = [...(mod.aspects ?? []), ...(cmd.aspects ?? [])];
      lines.push(`// Module: ${mod.name} | Command: ${cmd.name} | Execution Mode: ${execMode}`);
      lines.push(`// Permission: ${cmd.permission ?? "none"} | Transaction: ${cmd.transaction} | Idempotency: ${cmd.idempotency}`);
      if (allCmdAspects.length > 0) {
        lines.push(`// Pre-frozen Target Meta: Object.freeze({ kind: "command", name: ${JSON.stringify(cmd.name)}, module: ${JSON.stringify(mod.name)} })`);
      }
      for (const asp of allCmdAspects) {
        if (asp.factoryArgs !== undefined) {
          lines.push(`// Hoisted Configured Aspect: ${asp.name}(${asp.factoryArgs.map((a) => canonical(a)).join(", ")})`);
        }
        if (asp.diScope || (asp.deps && asp.deps.length > 0)) {
          lines.push(`// Static DI Aspect (${asp.diScope ?? "application"}): ${asp.name}.instantiate(${(asp.deps ?? []).join(", ")})`);
        }
      }
      lines.push(`export async function dispatch_${cmd.className.replace(/[^A-Za-z0-9_]/g, "_")}(ctx: OperationContext, input: unknown) {`);
      const aspectProvenance = plan?.aspectProvenance ?? [
        ...(mod.aspects ?? []).map((aspect) => ({
          name: aspect.name,
          binding: aspect.binding ?? "explicit" as const,
          declaredBy: aspect.declaredBy ?? "module" as const,
          boundary: "module" as const,
          ...(aspect.policyId === undefined ? {} : { policyId: aspect.policyId }),
          ...(aspect.fabricId === undefined ? {} : { fabricId: aspect.fabricId }),
          ...(aspect.requiredBy === undefined ? {} : { requiredBy: aspect.requiredBy }),
          ...(aspect.factoryArgs === undefined ? {} : { factoryArgs: aspect.factoryArgs }),
        })),
        ...(cmd.aspects ?? []).map((aspect) => ({
          name: aspect.name,
          binding: aspect.binding ?? "explicit" as const,
          declaredBy: aspect.declaredBy ?? "command" as const,
          boundary: "command" as const,
          ...(aspect.policyId === undefined ? {} : { policyId: aspect.policyId }),
          ...(aspect.fabricId === undefined ? {} : { fabricId: aspect.fabricId }),
          ...(aspect.requiredBy === undefined ? {} : { requiredBy: aspect.requiredBy }),
          ...(aspect.factoryArgs === undefined ? {} : { factoryArgs: aspect.factoryArgs }),
        })),
      ];
      if (aspectProvenance.length > 0) {
        lines.push(`  // Compiled aspect chain: ${aspectProvenance.map(formatLspAspectProvenance).join(" -> ")}`);
      }
      const indent = "  ";
      for (const stage of stages) {
        lines.push(`${indent}// Stage: ${stage}`);
      }
      lines.push(`  const handler = new ${cmd.className}(/* static DI constructor args from ${mod.name} */);`);
      lines.push(`  return await commandExecutor.execute(${JSON.stringify(cmd.name)}, ctx, input, (tx) => handler.execute(input, tx));`);
      lines.push(`}`);
      return lines.join("\n");
    }

    const ctrl = mod.controllers.find((c) => c.className === subject);
    if (ctrl) {
      lines.push(`// Module: ${mod.name} | Controller: ${ctrl.className} (${ctrl.path})`);
      for (const route of ctrl.routes) {
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const plan = plans.find((p) =>
          p.kind === "route" && p.module === mod.name && p.name === `${route.method} ${fullPath}`);
        const boundCmd = route.command === undefined
          ? undefined
          : mod.commands.find((c) => c.className === route.command || c.name === route.command);
        const mode = classifyAspectPipelineExecutionMode({
          kind: "route",
          moduleAspects: mod.aspects,
          targetAspects: route.aspects,
          boundCommandAspects: boundCmd?.aspects,
          isCommandBoundRoute: route.command !== undefined,
        });
        const chain = plan?.aspectProvenance?.map(formatLspAspectProvenance).join(", ");
        lines.push(
          `// ${route.method} ${route.path} [mode=${mode}] -> [${(plan?.stages ?? [route.handler]).join(" -> ")}]${chain ? ` | aspects: ${chain}` : ""}`,
        );
      }
      return lines.join("\n");
    }

    const job = (mod.jobs ?? []).find((j) => j.className === subject || j.name === subject);
    if (job) {
      const plan = plans.find((p) => p.kind === "job" && p.name === job.name);
      const mode = classifyAspectPipelineExecutionMode({
        kind: "job",
        moduleAspects: mod.aspects,
        targetAspects: job.aspects,
      });
      lines.push(`// Module: ${mod.name} | Job: ${job.name} | Execution Mode: ${mode}`);
      lines.push(`// Stages: ${(plan?.stages ?? [`${job.className}.run`]).join(" -> ")}`);
      if (plan?.aspectProvenance && plan.aspectProvenance.length > 0) {
        lines.push(`// Aspects: ${plan.aspectProvenance.map(formatLspAspectProvenance).join(" -> ")}`);
      }
      return lines.join("\n");
    }

    if (mod.name === subject || mod.className === subject) {
      lines.push(`// Module: ${mod.name} (${mod.className})`);
      lines.push(`// Providers: ${mod.providers.map((p) => `${p.token} [${p.scope ?? "singleton"}]`).join(", ") || "none"}`);
      lines.push(`// Commands: ${mod.commands.map((c) => c.name).join(", ") || "none"}`);
      lines.push(`// Controllers: ${mod.controllers.map((c) => c.className).join(", ") || "none"}`);
      if (mod.fabric) {
        const fabSummary: string[] = [];
        if (mod.fabric.importers) fabSummary.push("importers");
        if (mod.fabric.verify) fabSummary.push(`verify(scope=${mod.fabric.verify.scope ?? "module"})`);
        if (mod.fabric.weave) fabSummary.push(`weave(${mod.fabric.weave.length})`);
        lines.push(`// Colocated Fabric: ${fabSummary.join(" + ")}`);
      }
      return lines.join("\n");
    }
  }

  try {
    lines.push(explainGraph(graph, subject));
  } catch {
    lines.push(`// No static execution plan matched "${subject}".`);
  }
  return lines.join("\n");
}

export class SupaCloudLanguageServer {
  private rootDir: string;
  private readonly openDocuments = new Map<string, string>();
  private readonly analysisCaches = new Map<string, DependencyGraphCache>();
  private readonly pendingChangedPaths = new Set<string>();
  private cachedAnalysis: LspAnalysisResult | null = null;
  private shutdownRequested = false;

  constructor(private readonly options: SupaCloudLanguageServerOptions = {}) {
    this.rootDir = resolve(options.rootDir ?? process.cwd());
  }

  async dispose(): Promise<void> {
    const caches = [...this.analysisCaches.values()];
    this.analysisCaches.clear();
    this.pendingChangedPaths.clear();
    await Promise.all(caches.map(async (cache) => {
      await cache.programSession?.reset();
    }));
  }

  private emit(method: string, params: unknown): void {
    this.options.onNotification?.({ jsonrpc: "2.0", method, params });
  }

  private async loadOptionalCatalog(analyzeRoot: string): Promise<DataCatalogDocument | null> {
    const candidates = [
      resolve(analyzeRoot, "data-catalog.json"),
      resolve(analyzeRoot, "generated", "data-catalog.json"),
      resolve(analyzeRoot, "..", "generated", "data-catalog.json"),
      resolve(analyzeRoot, "..", ".supacloud", "generated", "data-catalog.json"),
      resolve(analyzeRoot, "..", ".supacloud-lite", "generated", "data-catalog.json"),
    ];
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      try {
        return parseDataCatalogDocument(JSON.parse(await readFile(candidate, "utf8")));
      } catch {
        // Ignore invalid optional catalog during live editing.
      }
    }
    return null;
  }

  private async loadOptionalProjectCompileOptions(analyzeRoot: string): Promise<CompileOptions | null> {
    const configDir = findExplicitConfigDir(analyzeRoot);
    if (!configDir) return null;
    try {
      const cfg = await loadSupacloudConfig(configDir);
      return compileOptionsFromConfig(cfg, configDir);
    } catch {
      // Ignore transient syntax/validation errors in supacloud.config.* during live editing.
      return null;
    }
  }

  private async runDeepDiagnostics(
    graph: ApplicationGraph,
    analyzeRoot: string,
    buffers: ReadonlyMap<string, string>,
    projectOptions?: CompileOptions | null,
  ): Promise<Diagnostic[]> {
    const diags: Diagnostic[] = [
      ...lintAspectUsage(graph),
      ...lintEffectErrorExhaustiveness(graph),
    ];
    const effectiveContracts = collectEffectiveContractSpecs(graph, projectOptions?.contracts);
    if (effectiveContracts.length > 0) {
      diags.push(...renderContractsModule(effectiveContracts).diagnostics);
      diags.push(...validateContractsAgainstGraph(effectiveContracts, graph));
    }
    const catalog = await this.loadOptionalCatalog(analyzeRoot);
    const loweredModFabrics = lowerModuleFabricsFromGraph(graph);
    const loweredCtrlFabrics = lowerControllerFabricsFromGraph(graph);
    const existingRuleIds = new Set((projectOptions?.architectureRules ?? []).map((r) => r.id));
    const combinedArchRules = [...(projectOptions?.architectureRules ?? [])];
    for (const r of [...loweredModFabrics.architectureRules, ...loweredCtrlFabrics.architectureRules]) {
      if (!existingRuleIds.has(r.id)) {
        existingRuleIds.add(r.id);
        combinedArchRules.push(r);
      }
    }
    const sourceFiles: SourceTextFile[] = [];
    const seenRel = new Set<string>();
    for (const [absFile, content] of buffers.entries()) {
      const rel = relative(analyzeRoot, absFile).replaceAll("\\", "/");
      if (rel !== "" && !rel.startsWith("..")) {
        seenRel.add(rel);
        sourceFiles.push({ file: rel, content });
      }
    }
    for (const mod of graph.modules) {
      for (const rel of [
        mod.file,
        ...mod.providers.map((p) => p.file),
        ...mod.controllers.map((c) => c.file),
        ...mod.commands.flatMap((cmd) => (cmd.file ? [cmd.file] : [])),
        ...(mod.jobs ?? []).flatMap((j) => (j.file ? [j.file] : [])),
      ]) {
        if (seenRel.has(rel)) continue;
        const abs = resolve(analyzeRoot, rel);
        if (existsSync(abs)) {
          seenRel.add(rel);
          sourceFiles.push({ file: rel, content: await readFile(abs, "utf8") });
        }
      }
    }
    if (sourceFiles.length > 0) {
      diags.push(...(await scanAspectImmutability(sourceFiles)));
      diags.push(
        ...(await scanUnusedProjectStaticAspects({
          graph,
          sourceFiles,
          ...(projectOptions?.defaultAspects ? { defaultAspects: projectOptions.defaultAspects } : {}),
          ...(projectOptions?.aspectPolicies ? { aspectPolicies: projectOptions.aspectPolicies } : {}),
          ...(projectOptions?.fabrics ? { fabrics: projectOptions.fabrics } : {}),
        })),
      );
    }
    if (combinedArchRules.length > 0) {
      const hasCodeMetricsRule = combinedArchRules.some((r) => r.kind === "code-metrics");
      const codeMetricsReport = hasCodeMetricsRule
        ? await computeApplicationCodeMetrics({ graph, sourceFiles })
        : undefined;
      diags.push(
        ...lintArchitectureRules({
          graph,
          rules: combinedArchRules,
          sourceFiles,
          ...(catalog ? { catalog } : {}),
          ...(codeMetricsReport ? { codeMetricsReport } : {}),
        }),
      );
    }
    if (catalog) {
      for (const [file, content] of buffers.entries()) {
        diags.push(...lintSqlAgainstCatalog({ sourceText: content, file, catalog }));
      }
    }
    const zmodelCandidates: string[] = [];
    if (projectOptions?.zmodel) {
      zmodelCandidates.push(
        projectOptions.zmodel.startsWith("/") ? projectOptions.zmodel : resolve(analyzeRoot, projectOptions.zmodel),
      );
    }
    zmodelCandidates.push(
      resolve(analyzeRoot, "zenstack", "schema.zmodel"),
      resolve(analyzeRoot, "prisma", "schema.zmodel"),
      resolve(analyzeRoot, "schema.zmodel"),
    );
    let zmodelFile: string | undefined;
    let zmodelText: string | undefined;
    for (const [bufFile, bufText] of buffers.entries()) {
      if (bufFile.endsWith(".zmodel")) {
        zmodelFile = relative(analyzeRoot, bufFile).replaceAll("\\", "/") || "schema.zmodel";
        zmodelText = bufText;
        break;
      }
    }
    if (!zmodelText) {
      for (const candidate of zmodelCandidates) {
        if (!existsSync(candidate)) continue;
        try {
          zmodelText = await readFile(candidate, "utf8");
          zmodelFile = relative(analyzeRoot, candidate).replaceAll("\\", "/") || "schema.zmodel";
          break;
        } catch {
          // Ignore unreadable optional zmodel during live editing.
        }
      }
    }
    if (zmodelText) {
      diags.push(...validateRebacZModelCatalog({
        graph,
        zmodelText,
        ...(zmodelFile !== undefined ? { zmodelFile } : {}),
      }));
    }
    diags.push(...validateInfraDeepGovernance({
      graph,
      ...(projectOptions ? { options: projectOptions } : {}),
      ...(catalog ? { catalog } : {}),
      ...(zmodelText !== undefined ? { zmodelText } : {}),
      ...(zmodelFile !== undefined ? { zmodelFile } : {}),
    }));
    return diags;
  }

  private async runAnalysis(targetFilePath?: string): Promise<LspAnalysisResult> {
    const analyzeRoot = targetFilePath ? inferProjectRoot(targetFilePath, this.rootDir) : this.rootDir;
    const buffers = new Map<string, string>();
    for (const [uri, text] of this.openDocuments.entries()) {
      buffers.set(uriToPath(uri), text);
    }
    const projectOptions = await this.loadOptionalProjectCompileOptions(analyzeRoot);
    if (this.options.analyze) {
      const custom = await this.options.analyze(analyzeRoot, buffers);
      const deepDiagnostics = await this.runDeepDiagnostics(custom.graph, analyzeRoot, buffers, projectOptions);
      this.cachedAnalysis = {
        rootDir: custom.rootDir ?? analyzeRoot,
        graph: custom.graph,
        diagnostics: [...custom.diagnostics, ...deepDiagnostics],
      };
      return this.cachedAnalysis;
    }

    const overlaidMap = new Map<string, string>();
    for (const [file, content] of buffers.entries()) {
      const rel = relative(analyzeRoot, file);
      if (rel !== "" && !rel.startsWith("..")) {
        overlaidMap.set(file, content);
      }
    }

    let cache = this.analysisCaches.get(analyzeRoot);
    if (!cache) {
      cache = createDependencyGraphCache();
      this.analysisCaches.set(analyzeRoot, cache);
    }
    const changedPaths = [...this.pendingChangedPaths].filter((file) => {
      const rel = relative(analyzeRoot, file);
      return rel !== "" && !rel.startsWith("..");
    });
    for (const file of changedPaths) this.pendingChangedPaths.delete(file);

    const rawGraph = await analyzeProject(
      analyzeRoot,
      projectOptions?.include,
      cache,
      changedPaths.length > 0 ? changedPaths : undefined,
      projectOptions?.effect ?? {},
      projectOptions?.outDir,
      overlaidMap,
    );
    const woven = await resolveDefaultAspects(
      rawGraph,
      projectOptions?.defaultAspects,
      analyzeRoot,
      projectOptions?.aspectPolicies,
      projectOptions?.aspectRules,
      {
        ...(projectOptions?.strictExplicitAspectOrder !== undefined
          ? { strictExplicitAspectOrder: projectOptions.strictExplicitAspectOrder }
          : {}),
        ...(projectOptions?.contracts ? { contracts: projectOptions.contracts } : {}),
      },
    );
    const graph = woven.graph;
    const validationDiagnostics = validateGraph(
      graph,
      projectOptions
        ? {
            strict: projectOptions.strict ?? true,
            ...(projectOptions.moduleBoundaryPreset ? { moduleBoundaryPreset: projectOptions.moduleBoundaryPreset } : {}),
            ...(projectOptions.moduleBoundaries ? { moduleBoundaries: projectOptions.moduleBoundaries } : {}),
            ...(projectOptions.disallowControllerDirectDb !== undefined
              ? { disallowControllerDirectDb: projectOptions.disallowControllerDirectDb }
              : {}),
            ...(projectOptions.detectOrphanModules !== undefined
              ? { detectOrphanModules: projectOptions.detectOrphanModules }
              : {}),
            ...(projectOptions.requireRoutePermissions !== undefined
              ? { requireRoutePermissions: projectOptions.requireRoutePermissions }
              : {}),
            ...(projectOptions.permissions !== undefined ? { permissions: projectOptions.permissions } : {}),
          }
        : { strict: true },
    );
    const deepDiagnostics = await this.runDeepDiagnostics(graph, analyzeRoot, buffers, projectOptions);
    let combined: Diagnostic[] = [...(graph.diagnostics ?? []), ...woven.diagnostics, ...validationDiagnostics, ...deepDiagnostics];
    if (graphHasDiagnosticSuppressions(graph)) {
      const suppFiles: SourceTextFile[] = [];
      const seenSupp = new Set<string>();
      for (const [absFile, content] of buffers.entries()) {
        const rel = relative(analyzeRoot, absFile).replaceAll("\\", "/");
        if (rel !== "" && !rel.startsWith("..")) {
          seenSupp.add(rel);
          suppFiles.push({ file: rel, content });
        }
      }
      for (const mod of graph.modules) {
        for (const rel of [
          mod.file,
          ...mod.controllers.map((c) => c.file),
          ...mod.commands.flatMap((cmd) => (cmd.file ? [cmd.file] : [])),
          ...(mod.jobs ?? []).flatMap((j) => (j.file ? [j.file] : [])),
        ]) {
          if (seenSupp.has(rel)) continue;
          const abs = resolve(analyzeRoot, rel);
          if (existsSync(abs)) {
            seenSupp.add(rel);
            suppFiles.push({ file: rel, content: await readFile(abs, "utf8") });
          }
        }
      }
      combined = await applyDiagnosticSuppressions({
        graph,
        diagnostics: combined,
        sourceFiles: suppFiles,
        strict: projectOptions?.strict ?? false,
      });
    }
    this.cachedAnalysis = { rootDir: analyzeRoot, graph, diagnostics: combined };
    return this.cachedAnalysis;
  }

  private async publishDiagnosticsForUri(uri: string): Promise<void> {
    const filePath = uriToPath(uri);
    if (filePath.endsWith(".zmodel")) {
      const zmodelText = await this.getDocumentText(uri);
      const zDiags: Diagnostic[] = [];
      try {
        const projected = emitPolicyRls(zmodelText, { roles: ["anon", "authenticated"] });
        const softDel = emitSoftDeleteProjection(zmodelText);
        zDiags.push(
          ...lintRlsIndexes({
            file: filePath,
            zmodelText,
            indexes: softDel.models.map((m) => ({
              schema: m.schema,
              table: m.table,
              columns: [m.columnName],
              method: "btree",
            })),
            policies: projected.policies,
          }),
        );
      } catch (err) {
        if (err instanceof PolicyRlsError || err instanceof Error) {
          zDiags.push({
            severity: "error",
            code: "policy-rls-unsupported",
            message: err.message,
            file: filePath,
            line: 1,
          });
        }
      }
      zDiags.push(...validateRebacZModelCatalog({
        zmodelText,
        zmodelFile: filePath,
      }));
      this.emit("textDocument/publishDiagnostics", {
        uri,
        diagnostics: toEditorDiagnostics(zDiags),
      });
      for (const openUri of this.openDocuments.keys()) {
        if (openUri.endsWith(".linq") || openUri.endsWith(".read.sql")) await this.publishDiagnosticsForUri(openUri);
      }
      return;
    }
    if (filePath.endsWith(".linq") || filePath.endsWith(".logdef") || filePath.endsWith(".read.sql")) {
      const rawText = await this.getDocumentText(uri);
      const projectRoot = findExplicitConfigDir(inferProjectRoot(filePath, this.rootDir)) ?? this.rootDir;
      const mapped = await compileSupaCloudMappedArtifact({ fileName: filePath, content: rawText, projectRoot });
      const mappedDiags: Diagnostic[] = mapped.diagnostics.map((d) => ({
        severity: "error",
        code: `content-mapper-${String(d.code)}`,
        errorCode: `SC${String(d.code)}`,
        message: d.messageText,
        file: filePath,
        line: rawText.slice(0, d.start).split(/\r?\n/).length,
      }));
      if ((filePath.endsWith(".linq") || filePath.endsWith(".read.sql")) && mappedDiags.length === 0) {
        mappedDiags.push(...(await this.evaluateLinqIndexDiagnostics(filePath, projectRoot, mapped.queryAccessPlan)));
      }
      this.emit("textDocument/publishDiagnostics", { uri, diagnostics: toEditorDiagnostics(mappedDiags) });
      return;
    }
    const analysis = await this.runAnalysis(filePath);
    const baseRoot = analysis.rootDir ?? inferProjectRoot(filePath, this.rootDir);
    const matching = analysis.diagnostics.filter(
      (diag) => !diag.file || resolveLspDiagnosticPath(baseRoot, diag.file) === resolve(filePath),
    );
    this.emit("textDocument/publishDiagnostics", {
      uri,
      diagnostics: toEditorDiagnostics(matching),
    });
  }

  private async evaluateLinqIndexDiagnostics(
    filePath: string,
    projectRoot: string,
    queryAccessPlan: readonly RustLinqTableAccessPathDto[] | undefined,
  ): Promise<Diagnostic[]> {
    if (!queryAccessPlan || queryAccessPlan.length === 0) return [];
    let zmodelText: string | undefined;
    let zmodelFile: string | undefined;
    for (const [docUri, docText] of this.openDocuments.entries()) {
      if (docUri.endsWith(".zmodel")) {
        zmodelText = docText;
        const rel = relative(projectRoot, uriToPath(docUri)).replaceAll("\\", "/");
        zmodelFile = rel && !rel.startsWith("..") ? rel : "schema.zmodel";
        break;
      }
    }
    if (!zmodelText) {
      for (const cand of ["schema.zmodel", "zenstack/schema.zmodel", "prisma/schema.zmodel", "../schema.zmodel"]) {
        const abs = resolve(projectRoot, cand);
        if (existsSync(abs)) {
          zmodelText = await readFile(abs, "utf8").catch(() => undefined);
          if (zmodelText) { zmodelFile = cand.startsWith("../") ? cand.slice(3) : cand; break; }
        }
      }
    }
    const sqlChunks: string[] = [];
    for (const relDir of ["migrations", "supabase/migrations", "db/migrations", "../migrations"]) {
      const absDir = resolve(projectRoot, relDir);
      if (!existsSync(absDir)) continue;
      const names = (await readdir(absDir).catch(() => [] as string[])).filter((n) => n.endsWith(".sql")).sort();
      for (const name of names) {
        const sqlPath = resolve(absDir, name);
        const buf = this.openDocuments.get(pathToUri(sqlPath));
        sqlChunks.push(buf ?? (await readFile(sqlPath, "utf8").catch(() => "")));
      }
    }
    const catalog = await this.loadOptionalCatalog(projectRoot);
    if (!zmodelText && !catalog) return [];
    const indexSql = sqlChunks.join("\n");
    const sourceKind = filePath.toLowerCase().endsWith(".sql") ? "sql" as const : "linq" as const;
    return evaluateLinqAccessPlanIndexes({
      queries: [{ file: filePath, queryAccessPlan, sourceKind }],
      ...(zmodelText ? { zmodelText } : {}),
      ...(zmodelFile ? { zmodelFile } : {}),
      ...(indexSql ? { indexSql } : {}),
      ...(catalog ? { models: catalog.models } : {}),
    });
  }

  private async getDocumentText(uri: string): Promise<string> {
    const cached = this.openDocuments.get(uri);
    if (cached !== undefined) return cached;
    try {
      return await readFile(uriToPath(uri), "utf8");
    } catch {
      return "";
    }
  }

  async handleMessage(message: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const hasId = message.id !== undefined && message.id !== null;
    try {
      const result = await this.dispatch(message.method, message.params);
      if (!hasId) return null;
      return { jsonrpc: "2.0", id: message.id!, result };
    } catch (error) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id: message.id!,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;

    switch (method) {
      case "initialize": {
        const rootUri = typeof p["rootUri"] === "string" ? p["rootUri"] : undefined;
        const rootPath = typeof p["rootPath"] === "string" ? p["rootPath"] : undefined;
        if (rootUri) this.rootDir = uriToPath(rootUri);
        else if (rootPath) this.rootDir = resolve(rootPath);
        return {
          capabilities: {
            textDocumentSync: 1,
            hoverProvider: true,
            definitionProvider: true,
            referencesProvider: true,
            inlayHintProvider: true,
            completionProvider: { triggerCharacters: ["\"", "'", "[", ",", "@"] },
            codeLensProvider: { resolveProvider: false },
            codeActionProvider: { codeActionKinds: ["quickfix"] },
            executeCommandProvider: {
              commands: [
                "supacloud.applyDiagnosticFix",
                "supacloud.explainNode",
                "supacloud.previewExpandedPipeline",
                "supacloud.previewAspectDiff",
                "supacloud.previewAspectAde",
                "supacloud.previewAspectDivorce",
                "supacloud.inspectFalsification",
              ],
            },
          },
          serverInfo: {
            name: "supacloud-lsp",
            version: "0.1.0",
          },
        };
      }

      case "initialized":
      case "$/cancelRequest":
        return null;

      case "shutdown":
        this.shutdownRequested = true;
        await this.dispose();
        return null;

      case "exit":
        await this.dispose();
        return { exited: this.shutdownRequested };

      case "textDocument/didOpen": {
        const td = (p["textDocument"] ?? {}) as { uri?: string; text?: string };
        if (td.uri && typeof td.text === "string") {
          this.openDocuments.set(td.uri, td.text);
          this.pendingChangedPaths.add(uriToPath(td.uri));
          await this.publishDiagnosticsForUri(td.uri);
        }
        return null;
      }

      case "textDocument/didChange": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        const changes = Array.isArray(p["contentChanges"]) ? (p["contentChanges"] as Array<{ text?: string }>) : [];
        const nextText = changes.at(-1)?.text;
        if (td.uri && typeof nextText === "string") {
          this.openDocuments.set(td.uri, nextText);
          this.pendingChangedPaths.add(uriToPath(td.uri));
          await this.publishDiagnosticsForUri(td.uri);
        }
        return null;
      }

      case "textDocument/didSave": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        if (td.uri) {
          this.pendingChangedPaths.add(uriToPath(td.uri));
          await this.publishDiagnosticsForUri(td.uri);
        }
        return null;
      }

      case "textDocument/didClose": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        if (td.uri) {
          this.openDocuments.delete(td.uri);
          this.pendingChangedPaths.add(uriToPath(td.uri));
          this.cachedAnalysis = null;
        }
        return null;
      }

      case "textDocument/codeLens": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        if (!td.uri) return [];
        const filePath = uriToPath(td.uri);
        const text = await this.getDocumentText(td.uri);
        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(filePath));
        const plans = createExecutionPlans(analysis.graph);
        const decls = findDeclarationLines(text);
        const lenses: Array<{
          range: { start: { line: number; character: number }; end: { line: number; character: number } };
          command: { title: string; command: string; arguments: unknown[] };
        }> = [];

        for (const decl of decls) {
          let title = `SupaCloud ${decl.decorator}: ${decl.symbol}`;
          let explainTarget = decl.symbol;
          if (decl.decorator === "Module") {
            const mod = analysis.graph.modules.find((m) => m.className === decl.symbol || m.name === decl.symbol);
            if (mod) {
              title = `DI Module: ${mod.providers.length} providers · ${mod.commands.length} commands · ${mod.controllers.length} controllers`;
              explainTarget = mod.name;
            }
          } else if (decl.decorator === "Command") {
            const cmdPlan = plans.find((plan) =>
              plan.kind === "command"
              && (plan.name === decl.symbol || analysis.graph.modules.some((m) =>
                m.commands.some((c) => c.className === decl.symbol && c.name === plan.name))));
            if (cmdPlan) {
              title = `Command Pipeline: ${cmdPlan.stages.join(" → ")}`;
              explainTarget = cmdPlan.module;
            }
          } else if (decl.decorator === "Job") {
            const jobPlan = plans.find((plan) =>
              plan.kind === "job"
              && (plan.name === decl.symbol || analysis.graph.modules.some((m) =>
                (m.jobs ?? []).some((j) => j.className === decl.symbol && j.name === plan.name))));
            if (jobPlan) {
              title = `Job Pipeline: ${jobPlan.stages.join(" → ")}`;
              explainTarget = jobPlan.module;
            }
          } else if (decl.decorator === "Controller") {
            const routePlans = plans.filter((plan) =>
              plan.kind === "route"
              && analysis.graph.modules.some((m) =>
                m.controllers.some((c) => c.className === decl.symbol && m.name === plan.module)));
            title = `Controller: ${routePlans.length} compiled routes`;
          }

          if (decl.decorator !== "Injectable" && !decl.ownerClass) {
            lenses.push({
              range: {
                start: { line: decl.line, character: 0 },
                end: { line: decl.line, character: decl.symbol.length + 1 },
              },
              command: {
                title,
                command: "supacloud.explainNode",
                arguments: [{ subject: explainTarget, uri: td.uri }],
              },
            });
            lenses.push({
              range: {
                start: { line: decl.line, character: 0 },
                end: { line: decl.line, character: decl.symbol.length + 1 },
              },
              command: {
                title: "Preview Expanded AOP",
                command: "supacloud.previewExpandedPipeline",
                arguments: [{ subject: decl.symbol, uri: td.uri }],
              },
            });
            if (decl.decorator === "Module") {
              lenses.push(
                {
                  range: {
                    start: { line: decl.line, character: 0 },
                    end: { line: decl.line, character: decl.symbol.length + 1 },
                  },
                  command: {
                    title: "ADE Review",
                    command: "supacloud.previewAspectAde",
                    arguments: [{ subject: explainTarget, uri: td.uri }],
                  },
                },
                {
                  range: {
                    start: { line: decl.line, character: 0 },
                    end: { line: decl.line, character: decl.symbol.length + 1 },
                  },
                  command: {
                    title: "Falsify Governance",
                    command: "supacloud.inspectFalsification",
                    arguments: [{ subject: explainTarget, uri: td.uri }],
                  },
                },
              );
            }
            if (decl.decorator === "Command" || decl.decorator === "Job" || decl.decorator === "Controller") {
              lenses.push({
                range: {
                  start: { line: decl.line, character: 0 },
                  end: { line: decl.line, character: decl.symbol.length + 1 },
                },
                command: {
                  title: "Diff Woven AOP",
                  command: "supacloud.previewAspectDiff",
                  arguments: [{ subject: decl.symbol, uri: td.uri }],
                },
              });
              const symbolHasWovenAspects = analysis.graph.modules.some((m) => {
                const modHas = (m.aspects?.length ?? 0) > 0;
                if (decl.decorator === "Command") {
                  const matched = m.commands.find((c) => c.className === decl.symbol || c.name === decl.symbol);
                  return Boolean(matched && (modHas || (matched.aspects?.length ?? 0) > 0));
                }
                if (decl.decorator === "Job") {
                  const matched = (m.jobs ?? []).find((j) => j.className === decl.symbol || j.name === decl.symbol);
                  return Boolean(matched && (modHas || (matched.aspects?.length ?? 0) > 0));
                }
                const ctrl = m.controllers.find((c) => c.className === decl.symbol);
                return Boolean(
                  ctrl
                  && (modHas
                    || (ctrl.aspects?.length ?? 0) > 0
                    || ctrl.routes.some((r) => (r.aspects?.length ?? 0) > 0)),
                );
              });
              if (symbolHasWovenAspects) {
                lenses.push({
                  range: {
                    start: { line: decl.line, character: 0 },
                    end: { line: decl.line, character: decl.symbol.length + 1 },
                  },
                  command: {
                    title: "Preview Divorce",
                    command: "supacloud.previewAspectDivorce",
                    arguments: [{ subject: decl.symbol, uri: td.uri }],
                  },
                });
              }
            }
          } else if (decl.ownerClass) {
            for (const mod of analysis.graph.modules) {
              const ctrl = mod.controllers.find((c) => c.className === decl.ownerClass);
              const route = ctrl?.routes.find((r) => r.handler === decl.symbol);
              if (ctrl && route) {
                const boundCmd = route.command === undefined
                  ? undefined
                  : mod.commands.find((c) => c.className === route.command || c.name === route.command);
                const hasWoven =
                  (mod.aspects?.length ?? 0) > 0
                  || (route.aspects?.length ?? 0) > 0
                  || (boundCmd?.aspects?.length ?? 0) > 0;
                if (hasWoven) {
                  const opName = `${route.method} ${joinRoutePaths(ctrl.path, route.path)}`;
                  lenses.push({
                    range: {
                      start: { line: decl.line, character: 0 },
                      end: { line: decl.line, character: decl.endChar },
                    },
                    command: {
                      title: "Diff Woven AOP",
                      command: "supacloud.previewAspectDiff",
                      arguments: [{ subject: opName, uri: td.uri }],
                    },
                  });
                }
                break;
              }
            }
          }
        }
        return lenses;
      }

      case "textDocument/completion": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        const pos = (p["position"] ?? {}) as { line?: number; character?: number };
        if (!td.uri) return { isIncomplete: false, items: [] };
        const filePath = uriToPath(td.uri);
        if (filePath.endsWith(".zmodel")) {
          return {
            isIncomplete: false,
            items: ZMODEL_META_COMPLETIONS.map((c) => ({
              label: c.label,
              kind: 15,
              detail: c.detail,
              insertText: c.insertText,
            })),
          };
        }
        const text = await this.getDocumentText(td.uri);
        const lineText = typeof pos.line === "number" ? (text.split(/\r?\n/)[pos.line] ?? "") : "";
        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(filePath));

        const items: Array<{ label: string; kind: number; detail: string; insertText?: string }> = [];
        const seen = new Set<string>();
        const pushItem = (item: { label: string; kind: number; detail: string; insertText?: string }) => {
          if (seen.has(item.label)) return;
          seen.add(item.label);
          items.push(item);
        };

        const wantsAspect = /\baspects\b|Aspect/.test(lineText);
        const wantsPermission = /\bpermission\b|\breadPermission\b/.test(lineText);
        const wantsInject = /@Inject\b/.test(lineText);

        for (const mod of analysis.graph.modules) {
          for (const provider of mod.providers) {
            if (!wantsAspect && !wantsPermission) {
              pushItem({
                label: provider.token,
                kind: wantsInject ? 21 : 9,
                detail: `Provider in ${mod.name} (${provider.scope ?? "singleton"})`,
              });
            }
          }
          for (const cmd of mod.commands) {
            if (cmd.permission && (wantsPermission || !wantsAspect)) {
              pushItem({
                label: cmd.permission,
                kind: 12,
                detail: `Command permission (${cmd.name})`,
              });
            }
            if (!wantsAspect && !wantsInject) {
              pushItem({
                label: cmd.name,
                kind: 6,
                detail: `Durable Command (${mod.name})`,
              });
            }
          }
          for (const asp of mod.aspects ?? []) {
            if (wantsAspect || !wantsInject) {
              pushItem({
                label: asp.name,
                kind: 3,
                detail: `Static Aspect (${mod.name})`,
              });
            }
          }
        }
        if (wantsAspect || (!wantsInject && !wantsPermission)) {
          for (const builtin of BUILTIN_ASPECT_COMPLETIONS) {
            pushItem({
              label: builtin.label,
              kind: 3,
              detail: builtin.detail,
            });
          }
        }
        if (/\bcontracts\b|\bpath\s*:|\bphase\s*:/.test(lineText)) {
          for (const ruleField of INLINE_CONTRACT_COMPLETIONS) {
            pushItem({
              label: ruleField.label,
              kind: 10,
              detail: ruleField.detail,
            });
          }
        }
        return { isIncomplete: false, items };
      }

      case "textDocument/references": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        const pos = (p["position"] ?? {}) as { line?: number; character?: number };
        if (!td.uri || typeof pos.line !== "number" || typeof pos.character !== "number") return [];
        const filePath = uriToPath(td.uri);
        const text = await this.getDocumentText(td.uri);
        const word = extractWordAt(text, pos.line, pos.character);
        if (!word) return [];

        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(filePath));
        const baseRoot = analysis.rootDir ?? inferProjectRoot(filePath, this.rootDir);
        const filesToScan = new Set<string>([resolve(filePath)]);
        for (const mod of analysis.graph.modules) {
          filesToScan.add(resolve(baseRoot, mod.file));
          for (const provider of mod.providers) filesToScan.add(resolve(baseRoot, provider.file));
          for (const ctrl of mod.controllers) filesToScan.add(resolve(baseRoot, ctrl.file));
          for (const asp of mod.aspects ?? []) {
            if (asp.file) filesToScan.add(resolve(baseRoot, asp.file));
          }
        }

        const regex = new RegExp(`\\b${escapeRegExp(word)}\\b`, "g");
        const locations: Array<{
          uri: string;
          range: { start: { line: number; character: number }; end: { line: number; character: number } };
        }> = [];
        for (const candidate of filesToScan) {
          const uri = pathToUri(candidate);
          const content = this.openDocuments.get(uri) ?? (existsSync(candidate) ? await readFile(candidate, "utf8") : "");
          if (!content) continue;
          const fileLines = content.split(/\r?\n/);
          for (let lineIdx = 0; lineIdx < fileLines.length; lineIdx += 1) {
            regex.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = regex.exec(fileLines[lineIdx]!)) !== null) {
              locations.push({
                uri,
                range: {
                  start: { line: lineIdx, character: m.index },
                  end: { line: lineIdx, character: m.index + word.length },
                },
              });
            }
          }
        }
        return locations;
      }

      case "textDocument/inlayHint": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        if (!td.uri) return [];
        const filePath = uriToPath(td.uri);
        const text = await this.getDocumentText(td.uri);
        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(filePath));
        const plans = createExecutionPlans(analysis.graph);
        const decls = findDeclarationLines(text);
        const hints: Array<{
          position: { line: number; character: number };
          label: string;
          kind: number;
          paddingLeft: boolean;
        }> = [];

        for (const decl of decls) {
          let label = "";
          if (decl.decorator === "Command") {
            const cmdPlan = plans.find((pl) =>
              pl.kind === "command"
              && (pl.name === decl.symbol || analysis.graph.modules.some((m) =>
                m.commands.some((c) => c.className === decl.symbol && c.name === pl.name))));
            if (cmdPlan) label = `⟐ ${cmdPlan.stages.join(" → ")}`;
          } else if (decl.decorator === "Job") {
            const jobPlan = plans.find((pl) =>
              pl.kind === "job"
              && (pl.name === decl.symbol || analysis.graph.modules.some((m) =>
                (m.jobs ?? []).some((j) => j.className === decl.symbol && j.name === pl.name))));
            if (jobPlan) label = `⟐ ${jobPlan.stages.join(" → ")}`;
          } else if (decl.decorator === "Injectable") {
            for (const mod of analysis.graph.modules) {
              const prov = mod.providers.find((pr) => pr.useClass === decl.symbol || pr.token === decl.symbol);
              if (prov) {
                label = `[${prov.scope ?? "singleton"} · ${mod.name}]`;
                break;
              }
            }
          } else if (decl.decorator === "Module") {
            const mod = analysis.graph.modules.find((m) => m.className === decl.symbol || m.name === decl.symbol);
            if (mod) {
              label = `[module:${mod.name} · exports:${mod.exports.length}]`;
            }
          } else if (decl.ownerClass) {
            for (const mod of analysis.graph.modules) {
              const ctrl = mod.controllers.find((c) => c.className === decl.ownerClass);
              const route = ctrl?.routes.find((r) => r.handler === decl.symbol);
              if (ctrl && route) {
                const fullPath = joinRoutePaths(ctrl.path, route.path);
                const opName = `${route.method} ${fullPath}`;
                const routePlan = plans.find((pl) => pl.kind === "route" && pl.module === mod.name && pl.name === opName);
                if (routePlan && ((mod.aspects?.length ?? 0) > 0 || (route.aspects?.length ?? 0) > 0)) {
                  label = `⟐ ${routePlan.stages.join(" → ")}`;
                }
                break;
              }
            }
          }
          if (label) {
            hints.push({
              position: { line: decl.line, character: decl.endChar },
              label: ` ${label}`,
              kind: 1,
              paddingLeft: true,
            });
          }
        }
        return hints;
      }

      case "textDocument/hover": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        const pos = (p["position"] ?? {}) as { line?: number; character?: number };
        if (!td.uri || typeof pos.line !== "number" || typeof pos.character !== "number") return null;
        const filePath = uriToPath(td.uri);
        const text = await this.getDocumentText(td.uri);
        if (filePath.endsWith(".linq") || filePath.endsWith(".logdef") || filePath.endsWith(".read.sql")) {
          const projectRoot = findExplicitConfigDir(inferProjectRoot(filePath, this.rootDir)) ?? this.rootDir;
          const mapped = await compileSupaCloudMappedArtifact({ fileName: filePath, content: text, projectRoot });
          const isReadQuery = filePath.endsWith(".linq") || filePath.endsWith(".read.sql");
          const indexDiags = isReadQuery
            ? await this.evaluateLinqIndexDiagnostics(filePath, projectRoot, mapped.queryAccessPlan)
            : [];
          const indexMd = isReadQuery && (mapped.queryAccessPlan?.length ?? 0) > 0
            ? indexDiags.length === 0
              ? ["- **Composite Index Check**: All queried B-tree E-S-R access paths covered"]
              : indexDiags.map((w) => `- **Warning (\`${w.errorCode ?? "SC4255"}\`)**: ${w.message}\n- **Recommended Fix**: ${w.suggestion ?? ""}`)
            : [];
          const mdParts = isReadQuery
            ? [
                filePath.endsWith(".linq")
                  ? "### EF Core LINQ → PostgreSQL Prepared Query (Rust Oxc)"
                  : "### Governed `.read.sql` → Typed PostgreSQL Query",
                ...indexMd,
                ...(mapped.compiledSql ? ["```sql", mapped.compiledSql, "```"] : []),
                "```ts",
                mapped.virtualTypeScript.trim(),
                "```",
              ]
            : [
                "### `.NET [LoggerMessage]` + `Disposable` AOT Projection",
                "```ts",
                mapped.virtualTypeScript.trim(),
                "```",
              ];
          return { contents: { kind: "markdown", value: mdParts.join("\n\n") } };
        }
        if (filePath.endsWith(".zmodel")) {
          const targetModel = findEnclosingZModelName(text, pos.line) ?? extractWordAt(text, pos.line, pos.character);
          if (!targetModel) return null;
          try {
            const projected = emitPolicyRls(text, { roles: ["anon", "authenticated"] });
            const triggers = emitModelTriggers(text);
            const outbox = emitOutboxProjection(text);
            const softDel = emitSoftDeleteProjection(text);
            const hybrid = emitHybridSearchProjection(text);
            const mapRe = new RegExp(`model\\s+${escapeRegExp(targetModel)}\\s*\\{[\\s\\S]*?@@map\\(\\s*"([^"]+)"\\s*\\)`);
            const tableName = mapRe.exec(text)?.[1] ?? targetModel;
            const tablePolicies = projected.policies.filter((pol) => pol.table === tableName);
            const ddlBlocks = [
              ...triggers.ddlArtifacts,
              ...outbox.ddlArtifacts,
              ...softDel.ddlArtifacts,
              ...hybrid.ddlArtifacts,
            ].filter((a) => a.targetTable.endsWith(`.${tableName}`));
            if (tablePolicies.length === 0 && ddlBlocks.length === 0) return null;
            const policyLines = tablePolicies.map(
              (pol) =>
                `CREATE POLICY "${pol.name}" ON "${pol.schema}"."${pol.table}" AS ${pol.permissive ? "PERMISSIVE" : "RESTRICTIVE"} FOR ${pol.command.toUpperCase()} TO ${pol.role}${pol.usingExpr ? ` USING (${pol.usingExpr})` : ""}${pol.checkExpr ? ` WITH CHECK (${pol.checkExpr})` : ""};`,
            );
            const activeFeatures: string[] = [];
            if (outbox.models.some((m) => m.table === tableName)) activeFeatures.push("Transactional Outbox");
            if (softDel.models.some((m) => m.table === tableName)) activeFeatures.push("Soft-Delete Lifecycle");
            if (hybrid.models.some((m) => m.table === tableName)) activeFeatures.push("Hybrid Search (RRF)");
            const sections = [
              `### ZModel \`${targetModel}\` (\`${tableName}\`) — Data-Plane Projection`,
              ...(activeFeatures.length > 0 ? [`- **Active Capabilities**: ${activeFeatures.join(" · ")}`] : []),
              ...(policyLines.length > 0 ? ["```sql", ...policyLines, "```"] : []),
              ...(ddlBlocks.length > 0 ? [`- **Active Data-Plane Artifacts**: ${ddlBlocks.map((b) => `\`${b.id}\``).join(", ")}`] : []),
            ];
            return {
              contents: {
                kind: "markdown",
                value: sections.join("\n\n"),
              },
            };
          } catch {
            return null;
          }
        }
        const word = extractWordAt(text, pos.line, pos.character);
        if (!word) return null;

        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(filePath));
        const plans = createExecutionPlans(analysis.graph);
        const baseRoot = analysis.rootDir ?? inferProjectRoot(filePath, this.rootDir);
        const resolvedHoverFile = resolve(filePath);
        const formatHoverAspect = (asp: { readonly name: string; readonly factoryArgs?: readonly StaticAspectJsonValue[]; readonly binding?: string; readonly declaredBy?: string; readonly experimental?: string }): string => {
          const args = asp.factoryArgs !== undefined ? `(${asp.factoryArgs.map((a) => canonical(a)).join(", ")})` : "";
          const origin = `${asp.binding ?? "explicit"}/${asp.declaredBy ?? "route"}`;
          const exp = asp.experimental ? ` (experimental: ${asp.experimental})` : "";
          return `\`${asp.name}${args}\` [${origin}]${exp}`;
        };

        for (const mod of analysis.graph.modules) {
          const job = (mod.jobs ?? []).find((j) => j.className === word || j.name === word);
          if (job) {
            const plan = plans.find((pl) => pl.kind === "job" && pl.module === mod.name && pl.name === job.name);
            const rebac = resolveOperationRebacInspection({ kind: "job", module: mod, job });
            return {
              contents: {
                kind: "markdown",
                value: [
                  `### Background Job \`${job.name}\``,
                  `- Module: \`${mod.name}\``,
                  `- Mode: \`${job.mode}\` | Idempotency: \`${job.idempotency}\``,
                  ...(job.queue ? [`- Queue: \`${job.queue}\``] : []),
                  ...(rebac ? [`- ReBAC: \`${rebac.permission}\` on domain \`${rebac.domainType ?? "(unset)"}\` (param: \`${rebac.resourceParam}\`, via \`${rebac.enforcement}\`)`] : []),
                  ...(job.contracts && job.contracts.length > 0 ? [`- Colocated Contracts: ${job.contracts.length} rule(s)`] : []),
                  ...(job.suppressDiagnostics && job.suppressDiagnostics.length > 0 ? [`- Audited Suppressions: ${job.suppressDiagnostics.map((s) => `\`${s.code}\``).join(", ")}`] : []),
                  ...(job.experimental ? [`- Experimental: \`${job.experimental}\``] : []),
                  ...(plan ? [`- Static Pipeline: \`${plan.stages.join(" → ")}\``] : []),
                ].join("\n"),
              },
            };
          }
          const ctrl = mod.controllers.find((c) => c.className === word);
          if (ctrl) {
            const cascaded = (ctrl.aspects ?? []).map((a) => `\`${a.name}\``);
            const skipped = (ctrl.skipAspects ?? []).map((s) => `\`${s.name}\``);
            const fabricParts: string[] = [];
            if (ctrl.fabric?.verify) fabricParts.push("verify");
            if (ctrl.fabric?.weave) fabricParts.push(`weave(${ctrl.fabric.weave.length})`);
            return {
              contents: {
                kind: "markdown",
                value: [
                  `### Controller \`${ctrl.className}\``,
                  `- Module: \`${mod.name}\` | Base Path: \`${ctrl.path}\` | Routes: \`${ctrl.routes.length}\``,
                  ...(fabricParts.length > 0 ? [`- TypeFabric: \`${fabricParts.join(" + ")}\``] : []),
                  ...(cascaded.length > 0 ? [`- Cascaded Aspects: ${cascaded.join(", ")}`] : []),
                  ...(skipped.length > 0 ? [`- Skipped Aspects: ${skipped.join(", ")}`] : []),
                  ...(ctrl.suppressDiagnostics && ctrl.suppressDiagnostics.length > 0 ? [`- Audited Suppressions: ${ctrl.suppressDiagnostics.map((s) => `\`${s.code}\``).join(", ")}`] : []),
                ].join("\n"),
              },
            };
          }
        }

        try {
          const explanation = explainGraph(analysis.graph, word);
          return {
            contents: {
              kind: "markdown",
              value: `\`\`\`text\n${explanation}\n\`\`\``,
            },
          };
        } catch {
          // Check command and route handler hover cards
          for (const mod of analysis.graph.modules) {
            const cmd = mod.commands.find((c) => c.className === word || c.name === word);
            if (cmd) {
              const plan = plans.find((pl) => pl.kind === "command" && pl.name === cmd.name);
              const rebac = resolveOperationRebacInspection({ kind: "command", module: mod, command: cmd });
              return {
                contents: {
                  kind: "markdown",
                  value: [
                    `### Durable Command \`${cmd.name}\``,
                    `- Module: \`${mod.name}\``,
                    `- Transaction: \`${cmd.transaction}\` | Idempotency: \`${cmd.idempotency}\``,
                    ...(cmd.permission ? [`- Permission: \`${cmd.permission}\``] : []),
                    ...(rebac ? [`- ReBAC: \`${rebac.permission}\` on domain \`${rebac.domainType ?? "(unset)"}\` (param: \`${rebac.resourceParam}\`, via \`${rebac.enforcement}\`)`] : []),
                    ...(cmd.contracts && cmd.contracts.length > 0 ? [`- Colocated Contracts: ${cmd.contracts.length} rule(s)`] : []),
                    ...(cmd.suppressDiagnostics && cmd.suppressDiagnostics.length > 0 ? [`- Audited Suppressions: ${cmd.suppressDiagnostics.map((s) => `\`${s.code}\``).join(", ")}`] : []),
                    ...(cmd.experimental ? [`- Experimental: \`${cmd.experimental}\``] : []),
                    ...(plan ? [`- Static Pipeline: \`${plan.stages.join(" → ")}\``] : []),
                  ].join("\n"),
                },
              };
            }
            for (const c of mod.controllers) {
              if (resolveLspDiagnosticPath(baseRoot, c.file) !== resolvedHoverFile) continue;
              const route = c.routes.find((r) => r.handler === word);
              if (route) {
                const fullPath = joinRoutePaths(c.path, route.path);
                const opName = `${route.method} ${fullPath}`;
                const plan = plans.find((pl) => pl.kind === "route" && pl.module === mod.name && pl.name === opName);
                const authLabel = route.permission
                  ? `permission: \`${route.permission}\``
                  : `auth: \`${route.auth ?? "public"}\``;
                const bindings = (route.aspects ?? []).map(formatHoverAspect);
                const rebac = resolveOperationRebacInspection({ kind: "route", module: mod, controller: c, route });
                return {
                  contents: {
                    kind: "markdown",
                    value: [
                      `### Route \`${opName}\``,
                      `- Module: \`${mod.name}\` | Controller: \`${c.className}\` | ${authLabel}`,
                      ...(rebac ? [`- ReBAC: \`${rebac.permission}\` on domain \`${rebac.domainType ?? "(unset)"}\` (param: \`${rebac.resourceParam}\`, via \`${rebac.enforcement}\`)`] : []),
                      ...(route.contracts && route.contracts.length > 0 ? [`- Colocated Contracts: ${route.contracts.length} rule(s)`] : []),
                      ...(route.suppressDiagnostics && route.suppressDiagnostics.length > 0 ? [`- Audited Suppressions: ${route.suppressDiagnostics.map((s) => `\`${s.code}\``).join(", ")}`] : []),
                      ...(bindings.length > 0 ? [`- Aspects: ${bindings.join(" → ")}`] : []),
                      ...(plan ? [`- Static Pipeline: \`${plan.stages.join(" → ")}\``] : []),
                    ].join("\n"),
                  },
                };
              }
            }
          }
          return null;
        }
      }

      case "textDocument/definition": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        const pos = (p["position"] ?? {}) as { line?: number; character?: number };
        if (!td.uri || typeof pos.line !== "number" || typeof pos.character !== "number") return null;
        const text = await this.getDocumentText(td.uri);
        const word = extractWordAt(text, pos.line, pos.character);
        if (!word) return null;

        const targetPath = uriToPath(td.uri);
        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(targetPath));
        const baseRoot = analysis.rootDir ?? inferProjectRoot(targetPath, this.rootDir);
        const makeLoc = (file: string, line = 1) => ({
          uri: pathToUri(resolve(baseRoot, file)),
          range: {
            start: { line: Math.max(0, line - 1), character: 0 },
            end: { line: Math.max(0, line - 1), character: 1 },
          },
        });

        for (const mod of analysis.graph.modules) {
          if (mod.name === word || mod.className === word) return makeLoc(mod.file, mod.line);
          const provider = mod.providers.find((pr) => pr.token === word || pr.useClass === word);
          if (provider) return makeLoc(provider.file, provider.line);
          const ctrl = mod.controllers.find((ct) => ct.className === word);
          if (ctrl) return makeLoc(ctrl.file, 1);
          const cmd = mod.commands.find((cm) => cm.className === word || cm.name === word);
          if (cmd) return makeLoc(cmd.file ?? mod.file, cmd.line ?? mod.line);
          const job = (mod.jobs ?? []).find((jb) => jb.className === word || jb.name === word);
          if (job) return makeLoc(job.file ?? mod.file, job.line ?? mod.line);
          const allModAspects = [
            ...(mod.aspects ?? []),
            ...mod.controllers.flatMap((ct) => [...(ct.aspects ?? []), ...ct.routes.flatMap((rt) => rt.aspects ?? [])]),
            ...mod.commands.flatMap((cm) => cm.aspects ?? []),
            ...(mod.jobs ?? []).flatMap((jb) => jb.aspects ?? []),
          ];
          const aspect = allModAspects.find((asp) => asp.name === word && asp.file);
          if (aspect?.file) return makeLoc(aspect.file, 1);
        }
        const resource = (analysis.graph.resources ?? []).find((res) => res.name === word || res.className === word);
        if (resource) return makeLoc(resource.file, resource.line);
        return null;
      }

      case "textDocument/codeAction": {
        const td = (p["textDocument"] ?? {}) as { uri?: string };
        if (!td.uri) return [];
        const filePath = uriToPath(td.uri);
        if (filePath.endsWith(".linq") || filePath.endsWith(".read.sql")) {
          const rawText = await this.getDocumentText(td.uri);
          const projectRoot = findExplicitConfigDir(inferProjectRoot(filePath, this.rootDir)) ?? this.rootDir;
          const mapped = await compileSupaCloudMappedArtifact({ fileName: filePath, content: rawText, projectRoot });
          const indexDiags = mapped.diagnostics.length === 0
            ? await this.evaluateLinqIndexDiagnostics(filePath, projectRoot, mapped.queryAccessPlan)
            : [];
          return await createEditorCodeActions(indexDiags, { rootDir: projectRoot });
        }
        const analysis = this.cachedAnalysis ?? (await this.runAnalysis(filePath));
        const baseRoot = analysis.rootDir ?? inferProjectRoot(filePath, this.rootDir);
        const matching = analysis.diagnostics.filter(
          (diag) => !diag.file || resolveLspDiagnosticPath(baseRoot, diag.file) === resolve(filePath),
        );
        return await createEditorCodeActions(matching, { rootDir: baseRoot });
      }

      case "workspace/executeCommand": {
        const cmd = typeof p["command"] === "string" ? p["command"] : "";
        const args = Array.isArray(p["arguments"]) ? p["arguments"] : [];
        if (cmd === "supacloud.applyDiagnosticFix") {
          const arg = (args[0] ?? {}) as { fix?: NonNullable<Diagnostic["fix"]>; expectedSourceHash?: string };
          if (!arg.fix) throw new Error("Missing diagnostic fix payload");
          const applied = await applyDiagnosticFix(arg.fix, {
            rootDir: this.cachedAnalysis?.rootDir ?? this.rootDir,
            dryRun: false,
            ...(arg.expectedSourceHash !== undefined ? { expectedSourceHash: arg.expectedSourceHash } : {}),
          });
          const fixedUri = pathToUri(applied.file);
          if (applied.changed && this.openDocuments.has(fixedUri)) {
            this.openDocuments.set(fixedUri, applied.content);
          }
          if (applied.changed && applied.file.endsWith(".zmodel")) {
            for (const openUri of this.openDocuments.keys()) {
              if (openUri.endsWith(".linq") || openUri.endsWith(".read.sql")) await this.publishDiagnosticsForUri(openUri);
            }
          }
          this.emit("supacloud/fixApplied", {
            uri: fixedUri,
            changed: applied.changed,
          });
          return applied;
        }
        if (cmd === "supacloud.explainNode") {
          const arg = (args[0] ?? {}) as { subject?: string; uri?: string };
          const targetPath = arg.uri ? uriToPath(arg.uri) : undefined;
          const analysis = this.cachedAnalysis ?? (await this.runAnalysis(targetPath));
          if (!arg.subject) return { explanation: "No subject provided" };
          try {
            return { explanation: explainGraph(analysis.graph, arg.subject) };
          } catch (error) {
            return { explanation: error instanceof Error ? error.message : String(error) };
          }
        }
        if (cmd === "supacloud.previewExpandedPipeline") {
          const arg = (args[0] ?? {}) as { subject?: string; uri?: string };
          const targetPath = arg.uri ? uriToPath(arg.uri) : undefined;
          const analysis = this.cachedAnalysis ?? (await this.runAnalysis(targetPath));
          const subject = arg.subject ?? "";
          return {
            subject,
            code: renderExpandedStaticPipeline(analysis.graph, subject),
          };
        }
        if (cmd === "supacloud.previewAspectDiff") {
          const arg = (args[0] ?? {}) as { subject?: string; uri?: string };
          const targetPath = arg.uri ? uriToPath(arg.uri) : undefined;
          const analysis = this.cachedAnalysis ?? (await this.runAnalysis(targetPath));
          const subject = arg.subject ?? "";
          const report = renderAspectDiffPreview(analysis.graph, subject ? { target: subject } : {});
          return {
            subject,
            diff: formatAspectDiffText(report),
            adeMarkdown: formatAspectAdeReviewMarkdown(report),
            entries: report.entries,
          };
        }
        if (cmd === "supacloud.previewAspectAde") {
          const arg = (args[0] ?? {}) as { subject?: string; uri?: string };
          const targetPath = arg.uri ? uriToPath(arg.uri) : undefined;
          const analysis = this.cachedAnalysis ?? (await this.runAnalysis(targetPath));
          const subject = arg.subject ?? "";
          const report = renderAspectDiffPreview(analysis.graph, subject ? { target: subject } : {});
          return {
            subject,
            markdown: formatAspectAdeReviewMarkdown(report),
            entries: report.entries,
          };
        }
        if (cmd === "supacloud.previewAspectDivorce") {
          const arg = (args[0] ?? {}) as { subject?: string; uri?: string };
          const targetPath = arg.uri ? uriToPath(arg.uri) : undefined;
          const analysis = this.cachedAnalysis ?? (await this.runAnalysis(targetPath));
          const analyzeRoot = analysis.rootDir ?? (targetPath ? inferProjectRoot(targetPath, this.rootDir) : this.rootDir);
          const projectOptions = await this.loadOptionalProjectCompileOptions(analyzeRoot);
          const configDir = findExplicitConfigDir(analyzeRoot);
          return await runLspAspectDivorcePreview(analyzeRoot, projectOptions, arg.subject ?? "", configDir);
        }
        if (cmd === "supacloud.inspectFalsification") {
          const arg = (args[0] ?? {}) as { subject?: string; uri?: string };
          const targetPath = arg.uri ? uriToPath(arg.uri) : undefined;
          const analysis = this.cachedAnalysis ?? (await this.runAnalysis(targetPath));
          return runLspFalsificationInspection(analysis.graph, arg.subject ?? "");
        }
        throw new Error(`Unsupported SupaCloud LSP command: ${cmd}`);
      }

      default:
        return null;
    }
  }
}

export function encodeLspFrame(payload: unknown): Buffer {
  const json = JSON.stringify(payload);
  const body = Buffer.from(json, "utf8");
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

const LSP_REQUEST_CANCELLED_CODE = -32800;

export interface StdioJsonRpcSessionHandle {
  writeMessage(payload: unknown): void;
  dispose(): void;
}

/**
 * Connects a sequential JSON-RPC 2.0 `Content-Length` stdio session powered by `vscode-jsonrpc/node`
 * (`StreamMessageReader` + `StreamMessageWriter`) with `$/cancelRequest` tracking (`-32800`).
 */
export function connectStdioJsonRpcSession(input: {
  readonly readable: Readable;
  readonly writable: Writable;
  readonly handleMessage: (message: JsonRpcRequest) => Promise<JsonRpcResponse | null>;
  readonly onExit?: () => void;
}): StdioJsonRpcSessionHandle {
  const reader = new StreamMessageReader(input.readable, "utf-8");
  const writer = new StreamMessageWriter(input.writable, "utf-8");
  const cancelledIds = new Set<string | number>();
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const writeSafe = (payload: unknown): void => {
    if (closed) return;
    void writer.write(payload as Message).catch(() => {
      // Ignore write failures after peer closes transport pipe.
    });
  };

  const dispose = (): void => {
    if (closed) return;
    closed = true;
    cancelledIds.clear();
    reader.dispose();
    writer.dispose();
  };

  reader.onClose(() => {
    closed = true;
  });
  reader.onError(() => {
    // Ignore malformed transport frames without crashing the stdio session.
  });

  reader.listen((rawMessage: Message) => {
    if (closed || !rawMessage || typeof rawMessage !== "object") return;
    const rec = rawMessage as unknown as Record<string, unknown>;
    const method = rec["method"];
    if (typeof method !== "string") return;

    if (method === "$/cancelRequest") {
      const params = rec["params"];
      if (params && typeof params === "object") {
        const cancelId = (params as Record<string, unknown>)["id"];
        if (typeof cancelId === "string" || typeof cancelId === "number") {
          cancelledIds.add(cancelId);
        }
      }
      return;
    }

    const rawId = rec["id"];
    const hasId = typeof rawId === "string" || typeof rawId === "number";
    const id = hasId ? rawId : undefined;
    const params = rec["params"];

    queue = queue
      .then(async () => {
        if (closed) return;
        if (id !== undefined && cancelledIds.has(id)) {
          cancelledIds.delete(id);
          writeSafe({
            jsonrpc: "2.0",
            id,
            error: {
              code: LSP_REQUEST_CANCELLED_CODE,
              message: "Request cancelled",
            },
          });
          return;
        }

        const request: JsonRpcRequest = {
          jsonrpc: "2.0",
          ...(id !== undefined ? { id } : {}),
          method,
          ...(params !== undefined ? { params } : {}),
        };
        const response = await input.handleMessage(request);
        if (closed) return;

        if (id !== undefined && cancelledIds.has(id)) {
          cancelledIds.delete(id);
          writeSafe({
            jsonrpc: "2.0",
            id,
            error: {
              code: LSP_REQUEST_CANCELLED_CODE,
              message: "Request cancelled",
            },
          });
          return;
        }

        if (response) {
          writeSafe(response);
        }
        if (method === "exit") {
          input.onExit?.();
        }
      })
      .catch(() => {
        // Keep sequential queue alive across unexpected handler errors.
      });
  });

  return {
    writeMessage: writeSafe,
    dispose,
  };
}

/**
 * Starts the JSON-RPC 2.0 stdio LSP loop (`vscode-jsonrpc/node` `Content-Length` framing).
 */
export function startStdioLanguageServer(options: SupaCloudLanguageServerOptions = {}): void {
  let sessionHandle: StdioJsonRpcSessionHandle | null = null;
  const server = new SupaCloudLanguageServer({
    ...options,
    onNotification: (notification) => {
      sessionHandle?.writeMessage(notification);
    },
  });

  sessionHandle = connectStdioJsonRpcSession({
    readable: process.stdin,
    writable: process.stdout,
    handleMessage: (message) => server.handleMessage(message),
    onExit: () => {
      process.exit(0);
    },
  });
}
