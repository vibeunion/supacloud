/**
 * LSP `Aspect Explorer` & `.mlsym` (`aspectUsageIndex`) Inbound CodeLens, Woven References,
 * Static Pipeline Expansion Preview, and `supacloud.aspectExplorer` Workspace Tree Query
 * (`Metalama 2026.1` Visual Studio Tools `Aspect Explorer` + `2027.0` `.mlsym` parity).
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildAspectIntrospectionManifest,
  queryAspectIntrospectionManifest,
  type AspectIntrospectionManifest,
  type AspectIntrospectionTargetEntry,
} from "./aspect-introspection";
import { classifyAspectPipelineExecutionMode } from "./aspect-testing";
import { canonical } from "./delivery-files";
import { createExecutionPlans, explainGraph } from "./inspect";
import type {
  ApplicationGraph,
  AspectDeclaredBy,
  AspectEffectKind,
  AspectSemanticRole,
  StaticAspectJsonValue,
} from "./types";
import { joinRoutePaths } from "./util";

export interface StaticAspectSourceDeclaration {
  readonly aspectName: string;
  readonly builderKind:
    | "defineStaticAspect"
    | "defineBoundaryAdvice"
    | "defineInjectableAspect"
    | "defineStaticAspectFactory"
    | "defineInjectableAspectFactory";
  /** 0-based line index in the source document. */
  readonly line: number;
  readonly startChar: number;
  readonly endChar: number;
}

export interface LspCodeLensEntry {
  readonly range: {
    readonly start: { readonly line: number; readonly character: number };
    readonly end: { readonly line: number; readonly character: number };
  };
  readonly command: {
    readonly title: string;
    readonly command: string;
    readonly arguments: unknown[];
  };
}

export interface LspLocationEntry {
  readonly uri: string;
  readonly range: {
    readonly start: { readonly line: number; readonly character: number };
    readonly end: { readonly line: number; readonly character: number };
  };
}

export interface AspectExplorerTargetLeaf {
  readonly id: string;
  readonly kind: "route" | "command" | "job";
  readonly name: string;
  readonly className: string;
  readonly handler?: string;
  readonly file: string;
  readonly line: number;
  readonly uri: string;
  readonly binding: "default" | "policy" | "explicit";
  readonly declaredBy: AspectDeclaredBy;
  readonly orderIndex: number;
  readonly policyId?: string;
  readonly fabricId?: string;
  readonly requiredBy?: string;
  readonly executionMode?: "direct" | "pipeline";
}

export interface AspectExplorerModuleGroup {
  readonly module: string;
  readonly file: string;
  readonly moduleTags: readonly string[];
  readonly targetCount: number;
  readonly targets: readonly AspectExplorerTargetLeaf[];
}

export interface AspectExplorerAspectNode {
  readonly aspect: string;
  readonly role?: AspectSemanticRole;
  readonly effectKind?: AspectEffectKind;
  readonly totalTargets: number;
  readonly totalModules: number;
  readonly modules: readonly AspectExplorerModuleGroup[];
}

export interface AspectExplorerTreeReport {
  readonly schema: "supacloud.lsp.aspect-explorer.v1";
  readonly semanticHash: string;
  readonly filterAspect?: string;
  readonly totalAspects: number;
  readonly totalWovenBindings: number;
  readonly aspects: readonly AspectExplorerAspectNode[];
}

const STATIC_ASPECT_DECL_RE =
  /\b(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(defineStaticAspectFactory|defineInjectableAspectFactory|defineInjectableAspect|defineBoundaryAdvice|defineStaticAspect)\s*(?:<[^>]*>)?\s*\(/;

function toFileUri(absPath: string): string {
  return pathToFileURL(resolve(absPath)).toString();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Scans a TypeScript source buffer for `defineStaticAspect*` / `defineBoundaryAdvice` /
 * `defineInjectableAspect*` declarations so LSP can attach inbound Aspect Explorer CodeLenses.
 */
export function findStaticAspectDeclarations(text: string): readonly StaticAspectSourceDeclaration[] {
  const out: StaticAspectSourceDeclaration[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i]!;
    const trimmed = lineText.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    let probe = lineText;
    if (i + 1 < lines.length && /\bconst\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*$/.test(trimmed)) {
      probe = `${lineText} ${lines[i + 1]!.trim()}`;
    }
    const m = STATIC_ASPECT_DECL_RE.exec(probe);
    if (!m) continue;
    const aspectName = m[1]!;
    const builderKind = m[2] as StaticAspectSourceDeclaration["builderKind"];
    const nameCol = Math.max(0, lineText.indexOf(aspectName));
    out.push({
      aspectName,
      builderKind,
      line: i,
      startChar: nameCol,
      endChar: nameCol + aspectName.length,
    });
  }
  return out;
}

/**
 * Builds inbound `"Aspect Explorer: Woven on N target(s) (M module(s))"` CodeLenses for every
 * static aspect declared in `text`, backed by the O(1) `.mlsym` `aspectUsageIndex`.
 */
export function buildAspectDeclarationCodeLenses(input: {
  readonly text: string;
  readonly uri: string;
  readonly graph: ApplicationGraph;
  readonly manifest?: AspectIntrospectionManifest;
}): readonly LspCodeLensEntry[] {
  const decls = findStaticAspectDeclarations(input.text);
  if (decls.length === 0) return [];
  const manifest = input.manifest ?? buildAspectIntrospectionManifest(input.graph);
  const targetById = new Map(manifest.targets.map((t) => [t.id, t] as const));

  const lenses: LspCodeLensEntry[] = [];
  for (const decl of decls) {
    const targetIds = manifest.aspectUsageIndex[decl.aspectName] ?? [];
    const modules = new Set<string>();
    for (const id of targetIds) {
      const target = targetById.get(id);
      if (target) modules.add(target.module);
    }
    for (const mod of manifest.modules) {
      if (mod.moduleAspects.includes(decl.aspectName)) {
        modules.add(mod.name);
      }
    }
    const title = targetIds.length === 0
      ? "Aspect Explorer: Woven on 0 boundary targets"
      : `Aspect Explorer: Woven on ${String(targetIds.length)} target(s) (${String(modules.size)} module(s))`;
    lenses.push({
      range: {
        start: { line: decl.line, character: decl.startChar },
        end: { line: decl.line, character: decl.endChar },
      },
      command: {
        title,
        command: "supacloud.aspectExplorer",
        arguments: [{ aspect: decl.aspectName, uri: input.uri }],
      },
    });
  }
  return lenses;
}

async function resolveTargetDeclarationSpan(
  target: AspectIntrospectionTargetEntry,
  baseRoot: string,
  openDocuments?: ReadonlyMap<string, string>,
): Promise<{ readonly uri: string; readonly line0: number; readonly startChar: number; readonly endChar: number }> {
  const absFile = resolve(baseRoot, target.file);
  const uri = toFileUri(absFile);
  const content = openDocuments?.get(uri) ?? (existsSync(absFile) ? await readFile(absFile, "utf8") : "");
  const lines = content ? content.split(/\r?\n/) : [];

  if (target.kind === "route" && target.handler && lines.length > 0) {
    const methodRe = new RegExp(
      `^(?:\\s*(?:public|private|protected|async|override)\\s+)*\\s*(${escapeRegExp(target.handler)})\\s*\\(`,
    );
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx]!;
      const m = methodRe.exec(lineText);
      if (m && !["if", "for", "while", "switch", "return", "constructor"].includes(m[1]!)) {
        const col = Math.max(0, lineText.indexOf(target.handler));
        return { uri, line0: idx, startChar: col, endChar: col + target.handler.length };
      }
    }
  }

  if (lines.length > 0) {
    const clsRe = new RegExp(`\\bclass\\s+(${escapeRegExp(target.className)})\\b`);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx]!;
      if (clsRe.test(lineText)) {
        const col = Math.max(0, lineText.indexOf(target.className));
        return { uri, line0: idx, startChar: col, endChar: col + target.className.length };
      }
    }
  }

  if (target.line !== undefined && target.line >= 1) {
    const line0 = target.line - 1;
    const row = lines[line0] ?? "";
    const col = Math.max(0, row.indexOf(target.className));
    return {
      uri,
      line0,
      startChar: col,
      endChar: row.includes(target.className) ? col + target.className.length : Math.max(1, row.length),
    };
  }

  return { uri, line0: 0, startChar: 0, endChar: 1 };
}

/**
 * Resolves LSP `Location` entries for every boundary target where `aspectName` is woven
 * according to `.mlsym` `aspectUsageIndex` — including implicit weaving via `defaultAspects`,
 * `aspectPolicies`, `fabrics`, `moduleFabric`, `transitiveModuleFabric`, and `controllerFabric`.
 */
export async function collectWovenAspectTargetLocations(input: {
  readonly graph: ApplicationGraph;
  readonly aspectName: string;
  readonly baseRoot: string;
  readonly openDocuments?: ReadonlyMap<string, string>;
  readonly manifest?: AspectIntrospectionManifest;
}): Promise<readonly LspLocationEntry[]> {
  const manifest = input.manifest ?? buildAspectIntrospectionManifest(input.graph);
  const matchedTargets = queryAspectIntrospectionManifest(manifest, { aspect: input.aspectName });
  if (matchedTargets.length === 0) return [];

  const locations: LspLocationEntry[] = [];
  for (const target of matchedTargets) {
    const span = await resolveTargetDeclarationSpan(target, input.baseRoot, input.openDocuments);
    locations.push({
      uri: span.uri,
      range: {
        start: { line: span.line0, character: span.startChar },
        end: { line: span.line0, character: span.endChar },
      },
    });
  }
  return locations;
}

/**
 * Builds the hierarchical `Aspect -> Module -> Target` `AspectExplorerTreeReport`
 * (`supacloud.lsp.aspect-explorer.v1`) for the `supacloud.aspectExplorer` workspace command.
 */
export async function buildAspectExplorerTree(input: {
  readonly graph: ApplicationGraph;
  readonly baseRoot: string;
  readonly openDocuments?: ReadonlyMap<string, string>;
  readonly filter?: {
    readonly aspect?: string;
    readonly module?: string;
    readonly kind?: "route" | "command" | "job";
  };
}): Promise<AspectExplorerTreeReport> {
  const manifest = buildAspectIntrospectionManifest(input.graph);
  const moduleMetaByName = new Map(manifest.modules.map((m) => [m.name, m] as const));
  const aspectNames = Object.keys(manifest.aspectUsageIndex)
    .filter((name) => !input.filter?.aspect || name === input.filter.aspect)
    .sort((a, b) => a.localeCompare(b));

  const aspectNodes: AspectExplorerAspectNode[] = [];
  let totalWovenBindings = 0;

  for (const aspectName of aspectNames) {
    const targets = queryAspectIntrospectionManifest(manifest, {
      aspect: aspectName,
      ...(input.filter?.module ? { module: input.filter.module } : {}),
      ...(input.filter?.kind ? { kind: input.filter.kind } : {}),
    });
    if (targets.length === 0 && input.filter?.module) continue;

    let role: AspectSemanticRole | undefined;
    let effectKind: AspectEffectKind | undefined;
    const byModule = new Map<string, AspectExplorerTargetLeaf[]>();

    for (const target of targets) {
      const prov = target.aspects.find((a) => a.name === aspectName);
      if (!prov) continue;
      role ??= prov.role;
      effectKind ??= prov.effectKind;
      const span = await resolveTargetDeclarationSpan(target, input.baseRoot, input.openDocuments);
      const leaf: AspectExplorerTargetLeaf = {
        id: target.id,
        kind: target.kind,
        name: target.name,
        className: target.className,
        ...(target.handler !== undefined ? { handler: target.handler } : {}),
        file: target.file,
        line: span.line0 + 1,
        uri: span.uri,
        binding: prov.binding,
        declaredBy: prov.declaredBy,
        orderIndex: prov.orderIndex,
        ...(prov.policyId !== undefined ? { policyId: prov.policyId } : {}),
        ...(prov.fabricId !== undefined ? { fabricId: prov.fabricId } : {}),
        ...(prov.requiredBy !== undefined ? { requiredBy: prov.requiredBy } : {}),
        ...(target.executionMode !== undefined ? { executionMode: target.executionMode } : {}),
      };
      const list = byModule.get(target.module) ?? [];
      list.push(leaf);
      byModule.set(target.module, list);
      totalWovenBindings += 1;
    }

    const moduleGroups: AspectExplorerModuleGroup[] = [...byModule.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([modName, leaves]) => {
        const modMeta = moduleMetaByName.get(modName);
        return {
          module: modName,
          file: modMeta?.file ?? leaves[0]?.file ?? "",
          moduleTags: modMeta?.tags ?? [],
          targetCount: leaves.length,
          targets: leaves,
        };
      });

    aspectNodes.push({
      aspect: aspectName,
      ...(role !== undefined ? { role } : {}),
      ...(effectKind !== undefined ? { effectKind } : {}),
      totalTargets: moduleGroups.reduce((acc, g) => acc + g.targetCount, 0),
      totalModules: moduleGroups.length,
      modules: moduleGroups,
    });
  }

  return {
    schema: "supacloud.lsp.aspect-explorer.v1",
    semanticHash: manifest.semanticHash,
    ...(input.filter?.aspect ? { filterAspect: input.filter.aspect } : {}),
    totalAspects: aspectNodes.length,
    totalWovenBindings,
    aspects: aspectNodes,
  };
}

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
