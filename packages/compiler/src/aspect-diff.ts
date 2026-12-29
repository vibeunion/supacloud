import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { analyzeProject } from "./analyze";
import { classifyAspectPipelineExecutionMode, type AspectPipelineExecutionMode } from "./aspect-testing";
import { lowerFabricsConfig } from "./config";
import {
  collectEffectiveContractSpecs,
  contractAspectExportName,
  renderContractsModule,
  type ContractValidatorSpec,
} from "./contract-codegen";
import { resolveDefaultAspects } from "./default-aspects";
import { canonical } from "./delivery-files";
import { createExecutionPlans, inspectApplicationAspects } from "./inspect";
import { resolveOperationRebacInspection, type OperationRebacInspection } from "./rebac-governance";
import type {
  ApplicationGraph,
  AspectPolicyConfig,
  AspectRefNode,
  AspectRulesMap,
  DefaultAspectsConfig,
  FabricConfig,
} from "./types";
import { joinRoutePaths } from "./util";

export interface TokenDiffSummary {
  readonly formattingOnly: boolean;
  readonly addedTokens: number;
  readonly removedTokens: number;
  readonly unchangedTokens: number;
  readonly compactDiff: string;
}

export type AspectStructuralChangeKind =
  | "explicit-unchanged"
  | "woven-implicit"
  | "options-merged"
  | "contract-auto-woven";

export interface AspectStructuralChange {
  readonly stageIndex: number;
  readonly aspectName: string;
  readonly callSignature: string;
  readonly changeKind: AspectStructuralChangeKind;
  readonly binding: string;
  readonly declaredBy: string;
  readonly role?: string;
  readonly effectKind?: string;
  readonly policyId?: string;
  readonly fabricId?: string;
  readonly requiredBy?: string;
}

export interface AspectDiffEntry {
  readonly module: string;
  readonly kind: "route" | "command" | "job";
  readonly operation: string;
  readonly file: string;
  readonly executionMode: AspectPipelineExecutionMode;
  readonly before: string;
  readonly after: string;
  readonly unifiedDiff: string;
  readonly hasWovenAspects: boolean;
  readonly structuralChanges: readonly AspectStructuralChange[];
  readonly tokenDiff: TokenDiffSummary;
  readonly mermaidDiagram: string;
}

export interface AspectDiffReport {
  readonly entries: readonly AspectDiffEntry[];
}

const MULTI_CHAR_OPS: readonly string[] = [
  "===", "!==", ">>>=", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=",
  "...", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.",
  "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**",
];

function tokenizeTypeScriptForDiff(source: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        const cur = source[i]!;
        if (cur === "\\") {
          i += 2;
          continue;
        }
        if (cur === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push(source.slice(start, i));
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i]!)) i += 1;
      tokens.push(source.slice(start, i));
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9a-zA-Z_.]/.test(source[i]!)) i += 1;
      tokens.push(source.slice(start, i));
      continue;
    }
    let matchedOp: string | undefined;
    for (const op of MULTI_CHAR_OPS) {
      if (source.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push(matchedOp);
      i += matchedOp.length;
      continue;
    }
    tokens.push(ch);
    i += 1;
  }
  return tokens;
}

/**
 * Computes a lexical token-level diff between two TypeScript snippets while
 * ignoring whitespace, line-wrap reflows, and comments (SeekMoon-style Token Diff).
 */
export function computeTypeScriptTokenDiff(before: string, after: string): TokenDiffSummary {
  const bTokens = tokenizeTypeScriptForDiff(before);
  const aTokens = tokenizeTypeScriptForDiff(after);

  // Guard LCS DP size for very large snippets by falling back to prefix/suffix trimming.
  let prefix = 0;
  while (prefix < bTokens.length && prefix < aTokens.length && bTokens[prefix] === aTokens[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < bTokens.length - prefix
    && suffix < aTokens.length - prefix
    && bTokens[bTokens.length - 1 - suffix] === aTokens[aTokens.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const bMid = bTokens.slice(prefix, bTokens.length - suffix);
  const aMid = aTokens.slice(prefix, aTokens.length - suffix);

  if (bMid.length === 0 && aMid.length === 0) {
    return {
      formattingOnly: true,
      addedTokens: 0,
      removedTokens: 0,
      unchangedTokens: bTokens.length,
      compactDiff: "(formatting/comments only — zero semantic token changes)",
    };
  }

  if (bMid.length * aMid.length <= 40_000) {
    const m = bMid.length;
    const n = aMid.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i]![j] = bMid[i] === aMid[j]
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    let added = 0;
    let removed = 0;
    let unchanged = prefix + suffix;
    const parts: string[] = [];
    const flushRemoved: string[] = [];
    const flushAdded: string[] = [];
    const emitPending = (): void => {
      if (flushRemoved.length > 0) {
        parts.push(`[-${flushRemoved.join(" ")}-]`);
        flushRemoved.length = 0;
      }
      if (flushAdded.length > 0) {
        parts.push(`{+${flushAdded.join(" ")}+}`);
        flushAdded.length = 0;
      }
    };
    while (i < m && j < n) {
      if (bMid[i] === aMid[j]) {
        emitPending();
        unchanged += 1;
        i += 1;
        j += 1;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        flushRemoved.push(bMid[i]!);
        removed += 1;
        i += 1;
      } else {
        flushAdded.push(aMid[j]!);
        added += 1;
        j += 1;
      }
    }
    while (i < m) {
      flushRemoved.push(bMid[i]!);
      removed += 1;
      i += 1;
    }
    while (j < n) {
      flushAdded.push(aMid[j]!);
      added += 1;
      j += 1;
    }
    emitPending();
    return {
      formattingOnly: false,
      addedTokens: added,
      removedTokens: removed,
      unchangedTokens: unchanged,
      compactDiff: parts.slice(0, 24).join(" ") + (parts.length > 24 ? " …" : ""),
    };
  }

  const compactDiff = [
    ...(bMid.length > 0 ? [`[-${bMid.slice(0, 32).join(" ")}${bMid.length > 32 ? " …" : ""}-]`] : []),
    ...(aMid.length > 0 ? [`{+${aMid.slice(0, 32).join(" ")}${aMid.length > 32 ? " …" : ""}+}`] : []),
  ].join(" ");
  return {
    formattingOnly: false,
    addedTokens: aMid.length,
    removedTokens: bMid.length,
    unchangedTokens: prefix + suffix,
    compactDiff,
  };
}

function classifyStructuralAspectChanges(
  allAspects: readonly AspectRefNode[],
): readonly AspectStructuralChange[] {
  return allAspects.map((asp, stageIndex) => {
    const binding = asp.binding ?? "explicit";
    const declaredBy = asp.declaredBy
      ?? (binding === "default" ? "defaultAspects" : binding === "policy" ? "aspectPolicies" : "route");
    let changeKind: AspectStructuralChangeKind = "woven-implicit";
    if (declaredBy === "contracts" || asp.role === "contract") {
      changeKind = "contract-auto-woven";
    } else if (asp.factoryArgs !== undefined && !isOperationDirectAspect(asp)) {
      changeKind = "options-merged";
    } else if (isOperationDirectAspect(asp)) {
      changeKind = "explicit-unchanged";
    }
    return {
      stageIndex,
      aspectName: asp.name,
      callSignature: formatAspectCall(asp),
      changeKind,
      binding,
      declaredBy,
      ...(asp.role ? { role: asp.role } : {}),
      ...(asp.effectKind ? { effectKind: asp.effectKind } : {}),
      ...(asp.policyId ? { policyId: asp.policyId } : {}),
      ...(asp.fabricId ? { fabricId: asp.fabricId } : {}),
      ...(asp.requiredBy ? { requiredBy: asp.requiredBy } : {}),
    };
  });
}

function quoteMermaidLabel(label: string): string {
  return `"${label.replaceAll("\"", "'").replaceAll("\r", " ").replaceAll("\n", " ")}"`;
}

/**
 * Renders a valid Mermaid `flowchart LR` diagram with every node label quoted
 * so parentheses, brackets, and colons inside HTTP routes and aspect provenance
 * tags never break Mermaid parsing.
 */
export function renderAspectPipelineMermaid(
  entry: Pick<AspectDiffEntry, "kind" | "operation" | "module" | "executionMode" | "structuralChanges">,
): string {
  const lines: string[] = ["flowchart LR"];
  lines.push(`  caller[${quoteMermaidLabel(`Caller -> ${entry.kind}: ${entry.operation}`)}]`);
  let prevId = "caller";
  for (const ch of entry.structuralChanges) {
    const nodeId = `s${ch.stageIndex}`;
    const rolePrefix = ch.role ? `${ch.role}: ` : "";
    const tagSuffix = `[${ch.declaredBy}]`;
    lines.push(`  ${nodeId}[${quoteMermaidLabel(`${rolePrefix}${ch.aspectName} ${tagSuffix}`)}]`);
    lines.push(`  ${prevId} --> ${nodeId}`);
    prevId = nodeId;
  }
  lines.push(`  handler[${quoteMermaidLabel(`Handler (${entry.executionMode})`)}]`);
  lines.push(`  ${prevId} --> handler`);
  return lines.join("\n");
}

function formatAspectCall(asp: AspectRefNode): string {
  if (asp.factoryArgs !== undefined) {
    return `${asp.name}(${asp.factoryArgs.map((arg) => JSON.stringify(arg)).join(", ")})`;
  }
  return asp.name;
}

function formatOriginBadge(ref: AspectRefNode): string {
  const binding = ref.binding ?? "explicit";
  const declaredBy = ref.declaredBy
    ?? (binding === "default" ? "defaultAspects" : binding === "policy" ? "aspectPolicies" : "route");
  const extra: string[] = [];
  if (ref.policyId) extra.push(`policy=${ref.policyId}`);
  if (ref.fabricId) extra.push(`fabric=${ref.fabricId}`);
  if (ref.requiredBy) extra.push(`requiredBy=${ref.requiredBy}`);
  return extra.length > 0
    ? `[${binding}/${declaredBy} ${extra.join(" ")}]`
    : `[${binding}/${declaredBy}]`;
}

function isOperationDirectAspect(ref: AspectRefNode): boolean {
  if (ref.binding === "default" || ref.binding === "policy" || Boolean(ref.requiredBy)) {
    return false;
  }
  if (ref.declaredBy === "controller" || ref.declaredBy === "controllerFabric" || ref.declaredBy === "inherited") {
    return false;
  }
  return true;
}

function isImplicitForMaterialize(ref: AspectRefNode): boolean {
  return !isOperationDirectAspect(ref);
}

function hasMergedFactoryArgsDiff(
  directAspects: readonly AspectRefNode[],
  rawArgsByName: ReadonlyMap<string, string | undefined> | undefined,
): boolean {
  if (!rawArgsByName) return false;
  for (const asp of directAspects) {
    if (!rawArgsByName.has(asp.name)) continue;
    const rawKey = rawArgsByName.get(asp.name);
    const wovenKey = asp.factoryArgs !== undefined ? canonical(asp.factoryArgs) : undefined;
    if (rawKey !== wovenKey) return true;
  }
  return false;
}

function buildUnifiedDiff(file: string, before: string, after: string): string {
  const bLines = before.split("\n");
  const aLines = after.split("\n");
  const out: string[] = [
    `--- handwritten/${file}`,
    `+++ woven/${file}`,
    `@@ -1,${bLines.length} +1,${aLines.length} @@`,
  ];
  const max = Math.max(bLines.length, aLines.length);
  for (let i = 0; i < max; i += 1) {
    const b = bLines[i];
    const a = aLines[i];
    if (b === a) {
      if (b !== undefined) out.push(` ${b}`);
      continue;
    }
    if (b !== undefined) out.push(`-${b}`);
    if (a !== undefined) out.push(`+${a}`);
  }
  return out.join("\n");
}

function renderBeforePipeline(label: string, explicitAspects: readonly AspectRefNode[], bodyCall: string): string {
  const lines = [
    `// Handwritten ${label}`,
    ...(explicitAspects.length > 0
      ? [`// explicit aspects: [${explicitAspects.map((a) => formatAspectCall(a)).join(", ")}]`]
      : [`// explicit aspects: (none)`]),
    `export async function invoke(context, next) {`,
  ];
  if (explicitAspects.length === 0) {
    lines.push(`  return await ${bodyCall};`);
  } else {
    explicitAspects.forEach((asp, idx) => {
      lines.push(`  // step${idx}: ${formatAspectCall(asp)} [explicit]`);
    });
    lines.push(`  return await composeExplicit([${explicitAspects.map((a) => formatAspectCall(a)).join(", ")}], () => ${bodyCall});`);
  }
  lines.push(`}`);
  return lines.join("\n");
}

function renderAfterPipeline(
  label: string,
  allAspects: readonly AspectRefNode[],
  stages: readonly string[],
  executionMode: AspectPipelineExecutionMode,
  bodyCall: string,
  rebac?: OperationRebacInspection,
): string {
  const lines = [
    `// Statically woven ${label} (zero runtime proxies/reflection)`,
    `// executionMode: ${executionMode}`,
    `// stages: ${stages.join(" -> ")}`,
    ...(rebac
      ? [`// rebac: domain=${rebac.domainType ?? "(unset)"} permission=${rebac.permission} param=${rebac.resourceParam} via=${rebac.enforcement}`]
      : []),
    `export async function invoke(context, next, observe) {`,
  ];

  const callTargets: string[] = [];
  for (let i = 0; i < allAspects.length; i += 1) {
    const asp = allAspects[i]!;
    const rawCall = formatAspectCall(asp);
    if (asp.deps !== undefined || asp.diScope !== undefined) {
      const bagExpr = asp.diScope === "request" || asp.diScope === "job"
        ? "context.scope"
        : "context.services";
      const resolvedVar = `__diAspect${i}`;
      lines.push(
        `  const ${resolvedVar} = resolveCompiledAspect(${bagExpr}, ${JSON.stringify(`${asp.name}:${asp.diScope ?? "application"}`)}, ${rawCall});`,
      );
      callTargets.push(resolvedVar);
    } else {
      callTargets.push(rawCall);
    }
  }

  if (executionMode === "monomorphic-unrolled" && allAspects.length > 0) {
    let unrolled = bodyCall;
    for (let i = allAspects.length - 1; i >= 0; i -= 1) {
      unrolled = `${callTargets[i]!}(context, async () => ${unrolled})`;
    }
    lines.push(
      `  if (observe === undefined && context.kind !== "command") {`,
      `    return await ${unrolled};`,
      `  }`,
    );
  }

  lines.push(
    `  context = Object.freeze({ ...context });`,
    `  const step${allAspects.length} = () => Promise.resolve().then(() => ${bodyCall});`,
  );
  for (let i = allAspects.length - 1; i >= 0; i -= 1) {
    const asp = allAspects[i]!;
    const stage = JSON.stringify(`aspect[${i}]:${asp.name}`);
    const metaTags: string[] = [];
    if (asp.role) metaTags.push(`role=${asp.role}`);
    if (asp.effectKind) metaTags.push(`effect=${asp.effectKind}`);
    lines.push(
      `  // ${formatOriginBadge(asp)}${metaTags.length > 0 ? ` ${metaTags.join(" ")}` : ""}`,
      `  const step${i} = () => compiledAspectStep(context, step${i + 1}, (step${i + 1}) => observeCompiledAspect(observe, ${stage}, () => ${callTargets[i]!}(context, step${i + 1})));`,
    );
  }
  lines.push(`  return await step0();`, `}`);
  return lines.join("\n");
}

/**
 * Generates Metalama-style before/after TypeScript previews and unified diffs
 * showing exactly how `defaultAspects`, `aspectPolicies`, `fabrics`, `@Module({ fabric })`,
 * transitive `requires`, and `module.aspects` are statically woven around each operation,
 * including DI aspect resolution and monomorphic unrolling fast paths.
 */
export function renderAspectDiffPreview(
  graph: ApplicationGraph,
  options: { readonly target?: string } = {},
): AspectDiffReport {
  const filter = options.target?.trim().toLowerCase();
  const plans = createExecutionPlans(graph);
  const planByKey = new Map<string, (typeof plans)[number]>();
  for (const p of plans) planByKey.set(`${p.kind}:${p.module}:${p.name}`, p);

  const entries: AspectDiffEntry[] = [];
  const matches = (modName: string, opName: string, className?: string): boolean => {
    if (!filter) return true;
    return modName.toLowerCase().includes(filter)
      || opName.toLowerCase().includes(filter)
      || Boolean(className?.toLowerCase().includes(filter));
  };

  for (const mod of graph.modules) {
    const modAspects = mod.aspects ?? [];
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const opName = `${route.method} ${joinRoutePaths(ctrl.path, route.path)}`;
        if (!matches(mod.name, opName, ctrl.className)) continue;
        const boundCommand = route.command === undefined
          ? undefined
          : mod.commands.find((c) => c.className === route.command || c.name === route.command);
        const routeAspects = route.aspects ?? [];
        const boundCmdAspects = boundCommand?.aspects ?? [];
        const allAspects = [...modAspects, ...routeAspects, ...boundCmdAspects];
        const explicitAspects = routeAspects.filter(isOperationDirectAspect);
        const hasWoven = allAspects.length > explicitAspects.length || routeAspects.some((a) => !isOperationDirectAspect(a));
        const executionMode = classifyAspectPipelineExecutionMode({
          kind: "route",
          moduleAspects: modAspects,
          targetAspects: routeAspects,
          boundCommandAspects: boundCmdAspects,
          isCommandBoundRoute: route.command !== undefined,
        });
        const plan = planByKey.get(`route:${mod.name}:${opName}`);
        const bodyCall = `${ctrl.className}.${route.handler}(context)`;
        const before = renderBeforePipeline(`route ${opName}`, explicitAspects, bodyCall);
        const rebac = resolveOperationRebacInspection({ kind: "route", module: mod, controller: ctrl, route });
        const after = renderAfterPipeline(`route ${opName}`, allAspects, plan?.stages ?? ["handler"], executionMode, bodyCall, rebac);
        const structuralChanges = classifyStructuralAspectChanges(allAspects);
        const tokenDiff = computeTypeScriptTokenDiff(before, after);
        const mermaidDiagram = renderAspectPipelineMermaid({
          kind: "route",
          operation: opName,
          module: mod.name,
          executionMode,
          structuralChanges,
        });
        entries.push({
          module: mod.name,
          kind: "route",
          operation: opName,
          file: ctrl.file,
          executionMode,
          before,
          after,
          unifiedDiff: buildUnifiedDiff(ctrl.file, before, after),
          hasWovenAspects: hasWoven,
          structuralChanges,
          tokenDiff,
          mermaidDiagram,
        });
      }
    }
    for (const cmd of mod.commands) {
      if (!matches(mod.name, cmd.name, cmd.className)) continue;
      const cmdAspects = cmd.aspects ?? [];
      const allAspects = [...modAspects, ...cmdAspects];
      const explicitAspects = cmdAspects.filter(isOperationDirectAspect);
      const hasWoven = allAspects.length > explicitAspects.length || cmdAspects.some((a) => !isOperationDirectAspect(a));
      const executionMode = classifyAspectPipelineExecutionMode({
        kind: "command",
        moduleAspects: modAspects,
        targetAspects: cmdAspects,
      });
      const plan = planByKey.get(`command:${mod.name}:${cmd.name}`);
      const file = cmd.file ?? mod.file;
      const bodyCall = `commandExecutor.execute(${JSON.stringify(cmd.name)}, context, () => ${cmd.className}.execute(context))`;
      const before = renderBeforePipeline(`command ${cmd.name}`, explicitAspects, bodyCall);
      const rebac = resolveOperationRebacInspection({ kind: "command", module: mod, command: cmd });
      const after = renderAfterPipeline(`command ${cmd.name}`, allAspects, plan?.stages ?? ["handler"], executionMode, bodyCall, rebac);
      const structuralChanges = classifyStructuralAspectChanges(allAspects);
      const tokenDiff = computeTypeScriptTokenDiff(before, after);
      const mermaidDiagram = renderAspectPipelineMermaid({
        kind: "command",
        operation: cmd.name,
        module: mod.name,
        executionMode,
        structuralChanges,
      });
      entries.push({
        module: mod.name,
        kind: "command",
        operation: cmd.name,
        file,
        executionMode,
        before,
        after,
        unifiedDiff: buildUnifiedDiff(file, before, after),
        hasWovenAspects: hasWoven,
        structuralChanges,
        tokenDiff,
        mermaidDiagram,
      });
    }
    for (const job of mod.jobs ?? []) {
      if (!matches(mod.name, job.name, job.className)) continue;
      const jobAspects = job.aspects ?? [];
      const allAspects = [...modAspects, ...jobAspects];
      const explicitAspects = jobAspects.filter(isOperationDirectAspect);
      const hasWoven = allAspects.length > explicitAspects.length || jobAspects.some((a) => !isOperationDirectAspect(a));
      const executionMode = classifyAspectPipelineExecutionMode({
        kind: "job",
        moduleAspects: modAspects,
        targetAspects: jobAspects,
      });
      const plan = planByKey.get(`job:${mod.name}:${job.name}`);
      const file = job.file ?? mod.file;
      const bodyCall = `${job.className}.run(context)`;
      const before = renderBeforePipeline(`job ${job.name}`, explicitAspects, bodyCall);
      const rebac = resolveOperationRebacInspection({ kind: "job", module: mod, job });
      const after = renderAfterPipeline(`job ${job.name}`, allAspects, plan?.stages ?? ["handler"], executionMode, bodyCall, rebac);
      const structuralChanges = classifyStructuralAspectChanges(allAspects);
      const tokenDiff = computeTypeScriptTokenDiff(before, after);
      const mermaidDiagram = renderAspectPipelineMermaid({
        kind: "job",
        operation: job.name,
        module: mod.name,
        executionMode,
        structuralChanges,
      });
      entries.push({
        module: mod.name,
        kind: "job",
        operation: job.name,
        file,
        executionMode,
        before,
        after,
        unifiedDiff: buildUnifiedDiff(file, before, after),
        hasWovenAspects: hasWoven,
        structuralChanges,
        tokenDiff,
        mermaidDiagram,
      });
    }
  }

  return { entries };
}

export function formatAspectDiffText(report: AspectDiffReport): string {
  if (report.entries.length === 0) return "No matching operations for aspect diff preview.";
  return report.entries.map((entry) => entry.unifiedDiff).join("\n\n");
}

/**
 * Formats a declaration-first ADE Markdown review combining inline Mermaid
 * pipeline flowcharts, structural stage provenance tables, and compact token diffs.
 */
export function formatAspectAdeReviewMarkdown(report: AspectDiffReport): string {
  if (report.entries.length === 0) {
    return "# ADE Aspect Review\n\nNo matching operations found.\n";
  }
  const sections: string[] = [
    "# ADE Semantic Aspect Review",
    "",
    `> Operations reviewed: **${report.entries.length}** | Woven: **${report.entries.filter((e) => e.hasWovenAspects).length}**`,
    "",
  ];
  for (const entry of report.entries) {
    sections.push(`## \`${entry.kind}\` ${entry.operation} (\`${entry.module}\`)`);
    sections.push("");
    sections.push(`- **Source**: \`${entry.file}\``);
    sections.push(`- **Execution Mode**: \`${entry.executionMode}\``);
    sections.push(
      `- **Token Diff**: formattingOnly=\`${entry.tokenDiff.formattingOnly}\`, +${entry.tokenDiff.addedTokens} / -${entry.tokenDiff.removedTokens} / =${entry.tokenDiff.unchangedTokens}`,
    );
    sections.push("");
    sections.push("```mermaid");
    sections.push(entry.mermaidDiagram);
    sections.push("```");
    sections.push("");
    if (entry.structuralChanges.length === 0) {
      sections.push("_No aspects woven onto this operation._");
    } else {
      sections.push("| Stage | Aspect | Kind | Source | Role / Effect | Provenance |");
      sections.push("| --- | --- | --- | --- | --- | --- |");
      for (const ch of entry.structuralChanges) {
        const roleEffect = [ch.role, ch.effectKind].filter(Boolean).join(" / ") || "-";
        const prov = [
          ch.policyId ? `policy=${ch.policyId}` : "",
          ch.fabricId ? `fabric=${ch.fabricId}` : "",
          ch.requiredBy ? `requiredBy=${ch.requiredBy}` : "",
        ].filter(Boolean).join(", ") || "-";
        sections.push(
          `| ${ch.stageIndex} | \`${ch.callSignature}\` | \`${ch.changeKind}\` | \`${ch.binding}/${ch.declaredBy}\` | ${roleEffect} | ${prov} |`,
        );
      }
    }
    sections.push("");
    sections.push("<details><summary>Compact Token Diff</summary>");
    sections.push("");
    sections.push("```text");
    sections.push(entry.tokenDiff.compactDiff);
    sections.push("```");
    sections.push("");
    sections.push("</details>");
    sections.push("");
  }
  return sections.join("\n");
}

/**
 * Verifies that materializing (`divorce`) implicit policies/fabrics into explicit
 * `aspects: [...]` declarations leaves every operation's compiled execution plan
 * and aspect stage sequence strictly equivalent.
 */
export function verifyAspectDivorceEquivalence(
  beforeGraph: ApplicationGraph,
  afterGraph: ApplicationGraph,
): { readonly equivalent: boolean; readonly mismatches: readonly string[] } {
  const beforePlans = createExecutionPlans(beforeGraph);
  const afterPlans = createExecutionPlans(afterGraph);
  const beforeMap = new Map(beforePlans.map((p) => [`${p.kind}:${p.module}:${p.name}`, p.stages]));
  const afterMap = new Map(afterPlans.map((p) => [`${p.kind}:${p.module}:${p.name}`, p.stages]));
  const beforeOps = inspectApplicationAspects(beforeGraph).operations;
  const afterOps = inspectApplicationAspects(afterGraph).operations;
  const sigOf = (op: (typeof beforeOps)[number]): string[] =>
    (op.aspectProvenance ?? []).map((p) =>
      p.factoryArgs !== undefined ? `${p.name}(${canonical(p.factoryArgs)})` : p.name);
  const beforeArgsMap = new Map(beforeOps.map((op) => [`${op.kind}:${op.module}:${op.operation}`, sigOf(op)]));
  const afterArgsMap = new Map(afterOps.map((op) => [`${op.kind}:${op.module}:${op.operation}`, sigOf(op)]));
  const keys = new Set([...beforeMap.keys(), ...afterMap.keys(), ...beforeArgsMap.keys(), ...afterArgsMap.keys()]);
  const mismatches: string[] = [];

  for (const key of [...keys].sort()) {
    const bStages = beforeMap.get(key);
    const aStages = afterMap.get(key);
    if (!bStages || !aStages) {
      mismatches.push(`${key}: missing in ${!bStages ? "before" : "after"} graph`);
      continue;
    }
    if (bStages.length !== aStages.length || bStages.some((s, i) => s !== aStages[i])) {
      mismatches.push(`${key}: [${bStages.join(" -> ")}] !== [${aStages.join(" -> ")}]`);
      continue;
    }
    const bArgs = beforeArgsMap.get(key) ?? [];
    const aArgs = afterArgsMap.get(key) ?? [];
    if (bArgs.length !== aArgs.length || bArgs.some((s, i) => s !== aArgs[i])) {
      mismatches.push(`${key}: args [${bArgs.join(" -> ")}] !== [${aArgs.join(" -> ")}]`);
    }
  }
  return { equivalent: mismatches.length === 0, mismatches };
}

export interface MaterializeAspectsOptions {
  readonly rootDir: string;
  readonly projectDir?: string;
  readonly outDir?: string;
  readonly defaultAspects?: DefaultAspectsConfig;
  readonly aspectPolicies?: readonly AspectPolicyConfig[];
  readonly aspectRules?: AspectRulesMap;
  readonly fabrics?: readonly FabricConfig[];
  readonly contracts?: readonly ContractValidatorSpec[];
  readonly stripConfigPolicies?: boolean;
  readonly dryRun?: boolean;
}

export interface MaterializedAspectFile {
  readonly file: string;
  readonly changed: boolean;
  readonly content: string;
  readonly unifiedDiff: string;
}

export interface MaterializeAspectsResult {
  readonly dryRun: boolean;
  readonly operationsMaterialized: number;
  readonly files: readonly MaterializedAspectFile[];
}

const ROUTE_DEC_SET = new Set(["Get", "Post", "Put", "Patch", "Delete", "Head", "Options", "Sse", "Ndjson"]);

function propNameOf(name: ts.PropertyName | undefined): string {
  if (!name) return "";
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : "";
}

function resolveImportSpecifierForFile(
  rootDir: string,
  _outDirAbs: string,
  targetFileAbs: string,
  aspect: AspectRefNode,
): string | undefined {
  if (aspect.importModule === "./contracts") {
    const contractsAbs = resolve(rootDir, "aspects/contracts.materialized");
    const rel = relative(dirname(targetFileAbs), contractsAbs).split(sep).join("/");
    return rel.startsWith(".") ? rel : `./${rel}`;
  }
  if (aspect.importModule) return aspect.importModule;
  const aspectRel = aspect.file ?? (aspect.importPath ? `${aspect.importPath}.ts` : undefined);
  if (!aspectRel) return undefined;
  const aspectAbs = resolve(rootDir, aspectRel);
  const rel = relative(dirname(targetFileAbs), aspectAbs)
    .split(sep)
    .join("/")
    .replace(/\.(?:ts|mts|cts|tsx)$/, "");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  let out = source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

function computePropertyRemovalEdit(
  source: string,
  sf: ts.SourceFile,
  prop: ts.PropertyAssignment,
): TextEdit {
  let start = prop.getStart(sf);
  let end = prop.end;
  if (source[end] === ",") end += 1;
  while (end < source.length && (source[end] === " " || source[end] === "\t")) end += 1;
  if (source[end] === "\r") end += 1;
  if (source[end] === "\n") end += 1;
  const prevNl = source.lastIndexOf("\n", start - 1);
  if (prevNl !== -1 && /^[ \t]*$/.test(source.slice(prevNl + 1, start))) {
    start = prevNl + 1;
  }
  return { start, end, text: "" };
}

function computeAspectsPropertyEdit(
  source: string,
  sf: ts.SourceFile,
  obj: ts.ObjectLiteralExpression,
  aspectExprs: readonly string[],
  stripContracts = false,
): TextEdit[] {
  const edits: TextEdit[] = [];
  const arrayLiteral = `[${aspectExprs.join(", ")}]`;
  const existingAspects = obj.properties.find(
    (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && propNameOf(p.name) === "aspects",
  );
  const removableProps = obj.properties.filter(
    (p): p is ts.PropertyAssignment =>
      ts.isPropertyAssignment(p)
      && (propNameOf(p.name) === "skipAspects" || (stripContracts && propNameOf(p.name) === "contracts")),
  );
  if (existingAspects) {
    edits.push({
      start: existingAspects.initializer.getStart(sf),
      end: existingAspects.initializer.end,
      text: arrayLiteral,
    });
    for (const prop of removableProps) {
      edits.push(computePropertyRemovalEdit(source, sf, prop));
    }
  } else if (removableProps.length > 0) {
    const [firstRemovable, ...restRemovable] = removableProps;
    edits.push({
      start: firstRemovable!.getStart(sf),
      end: firstRemovable!.end,
      text: `aspects: ${arrayLiteral}`,
    });
    for (const prop of restRemovable) {
      edits.push(computePropertyRemovalEdit(source, sf, prop));
    }
  } else {
    const pos = obj.end - 1;
    const sepText = obj.properties.length > 0 && !obj.properties.hasTrailingComma ? ", " : " ";
    edits.push({ start: pos, end: pos, text: `${sepText}aspects: ${arrayLiteral} ` });
  }
  return edits;
}

/**
 * Metalama `divorce` equivalent for SupaCloud static AOP: materializes all
 * woven `defaultAspects`, `aspectPolicies`, `fabrics`, `@Module({ fabric })`,
 * and transitive `requires` prerequisites directly into explicit `aspects: [...]`
 * declarations and imports on routes, commands, and jobs so the project compiles
 * cleanly without implicit weaving.
 */
export async function materializeProjectAspects(
  options: MaterializeAspectsOptions,
): Promise<MaterializeAspectsResult> {
  const rootDir = resolve(options.rootDir);
  const projectDir = resolve(options.projectDir ?? dirname(rootDir));
  const outDirAbs = resolve(options.outDir ?? resolve(projectDir, "generated"));
  const dryRun = options.dryRun !== false;

  const rawGraph = await analyzeProject(rootDir);
  const loweredPolicies = options.fabrics ? lowerFabricsConfig(options.fabrics).aspectPolicies : [];
  const seenPolicyIds = new Set((options.aspectPolicies ?? []).map((p) => p.id));
  const effectivePolicies: readonly AspectPolicyConfig[] = [
    ...(options.aspectPolicies ?? []),
    ...loweredPolicies.filter((p) => !seenPolicyIds.has(p.id)),
  ];

  const woven = await resolveDefaultAspects(
    rawGraph,
    options.defaultAspects,
    rootDir,
    effectivePolicies,
    options.aspectRules,
    options.contracts ? { contracts: options.contracts } : undefined,
  );
  const graph = woven.graph;

  interface TargetOp {
    readonly className: string;
    readonly kind: "command" | "job" | "route";
    readonly handlerName?: string;
    readonly aspects: readonly AspectRefNode[];
  }

  const opsByFile = new Map<string, TargetOp[]>();
  const addOp = (relFile: string, op: TargetOp): void => {
    const abs = resolve(rootDir, relFile);
    const list = opsByFile.get(abs) ?? [];
    list.push(op);
    opsByFile.set(abs, list);
  };

  const rawAspectArgsByOp = new Map<string, Map<string, string | undefined>>();
  const recordRawArgs = (key: string, aspects: readonly AspectRefNode[] | undefined): void => {
    if (!aspects || aspects.length === 0) return;
    const map = new Map<string, string | undefined>();
    for (const asp of aspects) {
      map.set(asp.name, asp.factoryArgs !== undefined ? canonical(asp.factoryArgs) : undefined);
    }
    rawAspectArgsByOp.set(key, map);
  };
  for (const mod of rawGraph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const opName = `${route.method} ${joinRoutePaths(ctrl.path, route.path)}`;
        recordRawArgs(`route:${mod.name}:${opName}`, route.aspects);
      }
    }
    for (const cmd of mod.commands) {
      recordRawArgs(`command:${mod.name}:${cmd.name}`, cmd.aspects);
    }
    for (const job of mod.jobs ?? []) {
      recordRawArgs(`job:${mod.name}:${job.name}`, job.aspects);
    }
  }

  let operationsMaterialized = 0;
  const stripControllerCascadeClasses = new Map<string, Set<string>>();
  const stripControllerFullFabricClasses = new Map<string, Set<string>>();
  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      const hasCtrlWeaveOnly = Boolean(ctrl.fabric && !ctrl.fabric.verify && (ctrl.fabric.weave?.length ?? 0) > 0);
      if (
        options.stripConfigPolicies
        && ((ctrl.aspects?.length ?? 0) > 0 || (ctrl.skipAspects?.length ?? 0) > 0 || hasCtrlWeaveOnly)
      ) {
        const absCtrl = resolve(rootDir, ctrl.file);
        const set = stripControllerCascadeClasses.get(absCtrl) ?? new Set<string>();
        set.add(ctrl.className);
        stripControllerCascadeClasses.set(absCtrl, set);
        if (hasCtrlWeaveOnly) {
          const fset = stripControllerFullFabricClasses.get(absCtrl) ?? new Set<string>();
          fset.add(ctrl.className);
          stripControllerFullFabricClasses.set(absCtrl, fset);
        }
      }
      for (const route of ctrl.routes) {
        const opName = `${route.method} ${joinRoutePaths(ctrl.path, route.path)}`;
        const aspects = route.aspects ?? [];
        const hasImplicit = aspects.some(isImplicitForMaterialize);
        const hasSkip = (route.skipAspects?.length ?? 0) > 0;
        const hasMergedArgs = hasMergedFactoryArgsDiff(aspects, rawAspectArgsByOp.get(`route:${mod.name}:${opName}`));
        if (!hasImplicit && !hasSkip && !hasMergedArgs) continue;
        operationsMaterialized += 1;
        addOp(ctrl.file, { className: ctrl.className, kind: "route", handlerName: route.handler, aspects });
      }
    }
    for (const cmd of mod.commands) {
      const aspects = cmd.aspects ?? [];
      const hasImplicit = aspects.some(isImplicitForMaterialize);
      const hasSkip = (cmd.skipAspects?.length ?? 0) > 0;
      const hasMergedArgs = hasMergedFactoryArgsDiff(aspects, rawAspectArgsByOp.get(`command:${mod.name}:${cmd.name}`));
      if (!hasImplicit && !hasSkip && !hasMergedArgs) continue;
      operationsMaterialized += 1;
      addOp(cmd.file ?? mod.file, { className: cmd.className, kind: "command", aspects });
    }
    for (const job of mod.jobs ?? []) {
      const aspects = job.aspects ?? [];
      const hasImplicit = aspects.some(isImplicitForMaterialize);
      const hasSkip = (job.skipAspects?.length ?? 0) > 0;
      const hasMergedArgs = hasMergedFactoryArgsDiff(aspects, rawAspectArgsByOp.get(`job:${mod.name}:${job.name}`));
      if (!hasImplicit && !hasSkip && !hasMergedArgs) continue;
      operationsMaterialized += 1;
      addOp(job.file ?? mod.file, { className: job.className, kind: "job", aspects });
    }
  }

  const stripFabricWeaveFiles = new Set<string>();
  if (options.stripConfigPolicies) {
    for (const mod of graph.modules) {
      if (mod.fabric?.weave && mod.fabric.weave.length > 0) {
        stripFabricWeaveFiles.add(resolve(rootDir, mod.file));
      }
      for (const ctrl of mod.controllers) {
        if (ctrl.fabric?.verify && (ctrl.fabric.weave?.length ?? 0) > 0) {
          stripFabricWeaveFiles.add(resolve(rootDir, ctrl.file));
        }
      }
    }
  }

  const allFilesToEdit = new Set<string>([
    ...opsByFile.keys(),
    ...stripFabricWeaveFiles,
    ...stripControllerCascadeClasses.keys(),
  ]);
  const files: MaterializedAspectFile[] = [];
  const stripInlineContracts = Boolean(options.stripConfigPolicies);

  const materializedContractAspectNames = new Set<string>();
  for (const opList of opsByFile.values()) {
    for (const op of opList) {
      for (const asp of op.aspects) {
        if (asp.importModule === "./contracts") {
          materializedContractAspectNames.add(asp.name);
        }
      }
    }
  }
  if (materializedContractAspectNames.size > 0) {
    const effectiveContracts = collectEffectiveContractSpecs(rawGraph, options.contracts);
    const materializedSpecs = effectiveContracts.filter((spec) => {
      try {
        return materializedContractAspectNames.has(contractAspectExportName(spec.name));
      } catch {
        return false;
      }
    });
    if (materializedSpecs.length > 0) {
      const materializedContractsAbs = resolve(rootDir, "aspects/contracts.materialized.ts");
      const prevContracts = existsSync(materializedContractsAbs)
        ? await readFile(materializedContractsAbs, "utf8")
        : "";
      const nextContracts = renderContractsModule(materializedSpecs).code;
      const relContractsFile = relative(projectDir, materializedContractsAbs).split(sep).join("/");
      const changed = nextContracts !== prevContracts;
      files.push({
        file: relContractsFile,
        changed,
        content: nextContracts,
        unifiedDiff: changed ? buildUnifiedDiff(relContractsFile, prevContracts, nextContracts) : "",
      });
    }
  }

  for (const absFile of allFilesToEdit) {
    if (!existsSync(absFile)) continue;
    const ops = opsByFile.get(absFile) ?? [];
    const original = await readFile(absFile, "utf8");
    const sf = await ts.createSourceFile(absFile, original, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const edits: TextEdit[] = [];
    const neededImports = new Map<string, Set<string>>();

    for (const op of ops) {
      const cls = sf.statements.find(
        (s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === op.className,
      );
      if (!cls) continue;
      const aspectExprs = op.aspects.map((a) => formatAspectCall(a));
      for (const asp of op.aspects) {
        const spec = resolveImportSpecifierForFile(rootDir, outDirAbs, absFile, asp);
        if (!spec) continue;
        const set = neededImports.get(spec) ?? new Set<string>();
        set.add(asp.name);
        neededImports.set(spec, set);
      }

      if (op.kind === "command" || op.kind === "job") {
        const decName = op.kind === "command" ? "Command" : "Job";
        const dec = (ts.getDecorators(cls) ?? []).find(
          (d) => ts.isCallExpression(d.expression) && d.expression.expression.getText(sf) === decName,
        );
        if (dec && ts.isCallExpression(dec.expression) && dec.expression.arguments[0] && ts.isObjectLiteralExpression(dec.expression.arguments[0])) {
          edits.push(...computeAspectsPropertyEdit(original, sf, dec.expression.arguments[0], aspectExprs, stripInlineContracts));
        }
      } else if (op.kind === "route" && op.handlerName) {
        const method = cls.members.find(
          (m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && propNameOf(m.name) === op.handlerName,
        );
        if (!method) continue;
        const dec = (ts.getDecorators(method) ?? []).find(
          (d) => ts.isCallExpression(d.expression) && ROUTE_DEC_SET.has(d.expression.expression.getText(sf)),
        );
        if (!dec || !ts.isCallExpression(dec.expression)) continue;
        const call = dec.expression;
        if (call.arguments[1] && ts.isObjectLiteralExpression(call.arguments[1])) {
          edits.push(...computeAspectsPropertyEdit(original, sf, call.arguments[1], aspectExprs, stripInlineContracts));
        } else if (call.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0])) {
          edits.push(...computeAspectsPropertyEdit(original, sf, call.arguments[0], aspectExprs, stripInlineContracts));
        } else if (call.arguments[0] && aspectExprs.length > 0) {
          const insertPos = call.arguments[0].end;
          edits.push({ start: insertPos, end: insertPos, text: `, { aspects: [${aspectExprs.join(", ")}] }` });
        } else if (call.arguments.length === 0 && aspectExprs.length > 0) {
          const insertPos = call.end - 1;
          edits.push({ start: insertPos, end: insertPos, text: `\"/\", { aspects: [${aspectExprs.join(", ")}] }` });
        }
      }
    }

    if (stripControllerCascadeClasses.has(absFile)) {
      const targetClasses = stripControllerCascadeClasses.get(absFile)!;
      for (const stmt of sf.statements) {
        if (!ts.isClassDeclaration(stmt) || !stmt.name || !targetClasses.has(stmt.name.text)) continue;
        const ctrlDec = (ts.getDecorators(stmt) ?? []).find(
          (d) => ts.isCallExpression(d.expression) && d.expression.expression.getText(sf) === "Controller",
        );
        if (!ctrlDec || !ts.isCallExpression(ctrlDec.expression)) continue;
        const call = ctrlDec.expression;
        const optsArg = call.arguments[1] && ts.isObjectLiteralExpression(call.arguments[1])
          ? call.arguments[1]
          : call.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0])
            ? call.arguments[0]
            : undefined;
        if (!optsArg) continue;
        const removeWholeCtrlFabric = stripControllerFullFabricClasses.get(absFile)?.has(stmt.name.text) ?? false;
        const removableKeys = removeWholeCtrlFabric ? ["aspects", "skipAspects", "fabric"] : ["aspects", "skipAspects"];
        const propsToRemove = optsArg.properties.filter(
          (p): p is ts.PropertyAssignment =>
            ts.isPropertyAssignment(p) && removableKeys.includes(propNameOf(p.name)),
        );
        if (propsToRemove.length === 0) continue;
        if (propsToRemove.length === optsArg.properties.length) {
          if (call.arguments[1] === optsArg && call.arguments[0]) {
            edits.push({ start: call.arguments[0].end, end: optsArg.end, text: "" });
          } else {
            edits.push({ start: optsArg.getStart(sf), end: optsArg.end, text: "{}" });
          }
        } else {
          for (const prop of propsToRemove) {
            edits.push(computePropertyRemovalEdit(original, sf, prop));
          }
        }
      }
    }

    if (stripFabricWeaveFiles.has(absFile)) {
      const visitFabric = (node: ts.Node): void => {
        const calleeLeaf = ts.isCallExpression(node) ? node.expression.getText(sf).split(".").pop() : undefined;
        if (
          ts.isCallExpression(node)
          && (calleeLeaf === "defineModuleFabric" || calleeLeaf === "defineTransitiveModuleFabric" || calleeLeaf === "defineControllerFabric")
        ) {
          const arg = node.arguments[0];
          if (arg && ts.isObjectLiteralExpression(arg)) {
            const weaveProp = arg.properties.find(
              (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && propNameOf(p.name) === "weave",
            );
            if (weaveProp) {
              edits.push(computePropertyRemovalEdit(original, sf, weaveProp));
            }
          }
        }
        if (ts.isPropertyAssignment(node) && propNameOf(node.name) === "fabric" && ts.isObjectLiteralExpression(node.initializer)) {
          const weaveProp = node.initializer.properties.find(
            (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && propNameOf(p.name) === "weave",
          );
          if (weaveProp) {
            edits.push(computePropertyRemovalEdit(original, sf, weaveProp));
          }
        }
        ts.forEachChild(node, visitFabric);
      };
      visitFabric(sf);
    }

    const existingImports = new Map<string, ts.ImportDeclaration>();
    const importedSymbols = new Set<string>();
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
        if (stmt.importClause.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
          existingImports.set(spec, stmt);
        }
        for (const el of stmt.importClause.namedBindings.elements) {
          importedSymbols.add(el.name.text);
        }
      }
    }

    const prependLines: string[] = [];
    for (const [spec, syms] of neededImports.entries()) {
      const missing = [...syms].filter((s) => !importedSymbols.has(s));
      if (missing.length === 0) continue;
      const existing = existingImports.get(spec);
      if (existing && existing.importClause?.namedBindings && ts.isNamedImports(existing.importClause.namedBindings)) {
        const nb = existing.importClause.namedBindings;
        const insertAt = nb.end - 1;
        const sepChar = nb.elements.length > 0 ? ", " : "";
        edits.push({ start: insertAt, end: insertAt, text: `${sepChar}${missing.join(", ")} ` });
      } else {
        prependLines.push(`import { ${missing.join(", ")} } from ${JSON.stringify(spec)};`);
      }
    }

    let nextContent = applyTextEdits(original, edits);
    if (prependLines.length > 0) {
      nextContent = `${prependLines.join("\n")}\n${nextContent}`;
    }

    const relFile = relative(projectDir, absFile).split(sep).join("/");
    const changed = nextContent !== original;
    files.push({
      file: relFile,
      changed,
      content: nextContent,
      unifiedDiff: changed ? buildUnifiedDiff(relFile, original, nextContent) : "",
    });
  }

  if (options.stripConfigPolicies) {
    const configPath = [
      resolve(projectDir, "supacloud.config.ts"),
      resolve(projectDir, "supacloud.config.mts"),
    ].find((p) => existsSync(p));
    if (configPath) {
      const original = await readFile(configPath, "utf8");
      const sf = await ts.createSourceFile(configPath, original, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const edits: TextEdit[] = [];
      const hasManualConfigContracts = (options.contracts ?? []).some(
        (spec) => !spec.target || spec.autoWeave === false,
      );
      const visit = (node: ts.Node): void => {
        if (ts.isObjectLiteralExpression(node)) {
          for (const member of node.properties) {
            if (!ts.isPropertyAssignment(member)) continue;
            const keyName = propNameOf(member.name);
            if (["defaultAspects", "aspectPolicies", "fabrics"].includes(keyName)) {
              edits.push(computePropertyRemovalEdit(original, sf, member));
              continue;
            }
            if (keyName === "contracts") {
              if (!hasManualConfigContracts) {
                edits.push(computePropertyRemovalEdit(original, sf, member));
              } else if (ts.isArrayLiteralExpression(member.initializer)) {
                for (const elem of member.initializer.elements) {
                  if (!ts.isObjectLiteralExpression(elem)) continue;
                  const hasTarget = elem.properties.some(
                    (p) => ts.isPropertyAssignment(p) && propNameOf(p.name) === "target",
                  );
                  if (!hasTarget) continue;
                  const autoWeaveProp = elem.properties.find(
                    (p): p is ts.PropertyAssignment =>
                      ts.isPropertyAssignment(p) && propNameOf(p.name) === "autoWeave",
                  );
                  if (autoWeaveProp) {
                    edits.push({
                      start: autoWeaveProp.initializer.getStart(sf),
                      end: autoWeaveProp.initializer.end,
                      text: "false",
                    });
                  } else {
                    const insertAt = elem.getStart(sf) + 1;
                    edits.push({ start: insertAt, end: insertAt, text: " autoWeave: false," });
                  }
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      const nextContent = applyTextEdits(original, edits);
      const relFile = relative(projectDir, configPath).split(sep).join("/");
      const changed = nextContent !== original;
      if (changed) {
        files.push({
          file: relFile,
          changed,
          content: nextContent,
          unifiedDiff: buildUnifiedDiff(relFile, original, nextContent),
        });
      }
    }
  }

  if (!dryRun) {
    for (const f of files) {
      if (!f.changed) continue;
      const absPath = resolve(projectDir, f.file);
      await mkdir(dirname(absPath), { recursive: true });
      const tmpPath = `${absPath}.supacloud-materialize-${randomUUID()}`;
      try {
        await writeFile(tmpPath, f.content, "utf8");
        await rename(tmpPath, absPath);
      } finally {
        await unlink(tmpPath).catch(() => {});
      }
    }
  }

  return { dryRun, operationsMaterialized, files };
}
