/**
 * Composable compile-time reference predicates & reference-kind filters
 * (`Metalama.Extensions.Architecture` `2024.2` `ReferencePredicate` `And`/`Or`/`Not` +
 * `2025.1` `ReferenceKinds` + `ReferenceGranularity` parity -> `SC4240` & `SC4251`).
 */
import * as ts from "@supacloud/db/typescript";
import { collectModuleConsumers, type ModuleFabricAccessEdge } from "./di-resolution";
import type { ApplicationGraph, AspectRefNode, Diagnostic, ModuleNode } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

export type InternalBoundaryRole = "controller" | "command" | "job" | "provider" | "aspect";

export type ArchitectureReferenceKind =
  | "module-import"
  | "di-inject"
  | "value-import"
  | "type-import"
  | "new-instantiation"
  | "inheritance";

export interface ArchitectureLeafCallerPredicate {
  readonly modules?: readonly string[];
  readonly tags?: readonly string[];
  readonly boundaries?: readonly InternalBoundaryRole[];
  readonly referenceKinds?: readonly ArchitectureReferenceKind[];
  readonly filePattern?: string;
}

export type ArchitectureCallerPredicate =
  | ArchitectureLeafCallerPredicate
  | { readonly and: readonly ArchitectureCallerPredicate[] }
  | { readonly or: readonly ArchitectureCallerPredicate[] }
  | { readonly not: ArchitectureCallerPredicate };

export interface ArchitectureReferenceContext {
  readonly callerModule: string;
  readonly callerTags: readonly string[];
  readonly callerBoundary?: InternalBoundaryRole;
  readonly referenceKind: ArchitectureReferenceKind;
  readonly callerFile: string;
}

export interface CanOnlyBeUsedFromArchitectureRule {
  readonly id: string;
  readonly kind: "can-only-be-used-from";
  readonly targetModules?: readonly string[];
  readonly targetTokens?: readonly string[];
  /**
   * Propagate `targetTokens` restrictions transitively to all derived subclasses, sub-interfaces,
   * and aliased DI tokens (`Metalama.Extensions.Validation` `ReferenceValidator.IncludeDerivedTypes`).
   */
  readonly includeDerivedTypes?: boolean;
  readonly targetImportPattern?: string;
  readonly allowedModules?: readonly string[];
  readonly allowedTags?: readonly string[];
  readonly allowedBoundaries?: readonly InternalBoundaryRole[];
  readonly allowedReferenceKinds?: readonly ArchitectureReferenceKind[];
  readonly whereCaller?: ArchitectureCallerPredicate;
  readonly allowIntraModule?: boolean;
  readonly severity?: "error" | "warn";
  readonly message?: string;
}

export interface CannotBeUsedFromArchitectureRule {
  readonly id: string;
  readonly kind: "cannot-be-used-from";
  readonly targetModules?: readonly string[];
  readonly targetTokens?: readonly string[];
  /**
   * Propagate `targetTokens` restrictions transitively to all derived subclasses, sub-interfaces,
   * and aliased DI tokens (`Metalama.Extensions.Validation` `ReferenceValidator.IncludeDerivedTypes`).
   */
  readonly includeDerivedTypes?: boolean;
  readonly targetImportPattern?: string;
  readonly forbiddenModules?: readonly string[];
  readonly forbiddenTags?: readonly string[];
  readonly forbiddenBoundaries?: readonly InternalBoundaryRole[];
  readonly referenceKinds?: readonly ArchitectureReferenceKind[];
  readonly whereCaller?: ArchitectureCallerPredicate;
  readonly checkIntraModule?: boolean;
  readonly severity?: "error" | "warn";
  readonly message?: string;
}

/**
 * Fluent boolean-combinator helpers mirroring `Metalama.Extensions.Architecture` `ReferencePredicate`
 * (`And`, `Or`, `Not`, `FromModules`, `FromTags`, `FromBoundaries`, `WithReferenceKinds`).
 */
export const archPredicates = Object.freeze({
  fromModules: (...modules: readonly string[]): ArchitectureCallerPredicate => ({ modules }),
  fromTags: (...tags: readonly string[]): ArchitectureCallerPredicate => ({ tags }),
  fromBoundaries: (...boundaries: readonly InternalBoundaryRole[]): ArchitectureCallerPredicate => ({ boundaries }),
  withReferenceKinds: (...referenceKinds: readonly ArchitectureReferenceKind[]): ArchitectureCallerPredicate => ({
    referenceKinds,
  }),
  matchingFile: (filePattern: string): ArchitectureCallerPredicate => ({ filePattern }),
  and: (...predicates: readonly ArchitectureCallerPredicate[]): ArchitectureCallerPredicate => ({ and: predicates }),
  or: (...predicates: readonly ArchitectureCallerPredicate[]): ArchitectureCallerPredicate => ({ or: predicates }),
  not: (predicate: ArchitectureCallerPredicate): ArchitectureCallerPredicate => ({ not: predicate }),
});

function isAndPredicate(
  pred: ArchitectureCallerPredicate,
): pred is { readonly and: readonly ArchitectureCallerPredicate[] } {
  return "and" in pred && Array.isArray(pred.and);
}

function isOrPredicate(
  pred: ArchitectureCallerPredicate,
): pred is { readonly or: readonly ArchitectureCallerPredicate[] } {
  return "or" in pred && Array.isArray(pred.or);
}

function isNotPredicate(
  pred: ArchitectureCallerPredicate,
): pred is { readonly not: ArchitectureCallerPredicate } {
  return "not" in pred && typeof pred.not === "object" && pred.not !== null;
}

/**
 * Evaluates a composable `ArchitectureCallerPredicate` (`and` / `or` / `not` / leaf)
 * against a resolved reference context.
 */
export function evaluateArchitectureCallerPredicate(
  predicate: ArchitectureCallerPredicate,
  ctx: ArchitectureReferenceContext,
): boolean {
  if (isAndPredicate(predicate)) {
    return predicate.and.every((child) => evaluateArchitectureCallerPredicate(child, ctx));
  }
  if (isOrPredicate(predicate)) {
    return predicate.or.some((child) => evaluateArchitectureCallerPredicate(child, ctx));
  }
  if (isNotPredicate(predicate)) {
    return !evaluateArchitectureCallerPredicate(predicate.not, ctx);
  }
  if (predicate.modules && predicate.modules.length > 0) {
    if (!predicate.modules.includes("*") && !predicate.modules.includes(ctx.callerModule)) {
      return false;
    }
  }
  if (predicate.tags && predicate.tags.length > 0) {
    if (!ctx.callerTags.some((t) => predicate.tags!.includes(t))) {
      return false;
    }
  }
  if (predicate.boundaries && predicate.boundaries.length > 0) {
    if (!ctx.callerBoundary || !predicate.boundaries.includes(ctx.callerBoundary)) {
      return false;
    }
  }
  if (predicate.referenceKinds && predicate.referenceKinds.length > 0) {
    if (!predicate.referenceKinds.includes(ctx.referenceKind)) {
      return false;
    }
  }
  if (predicate.filePattern) {
    const re = new RegExp(predicate.filePattern);
    if (!re.test(ctx.callerFile.replaceAll("\\", "/"))) {
      return false;
    }
  }
  return true;
}

export function classifyModuleProviderBoundaryRole(
  mod: ModuleNode,
  providerClassOrToken: string,
): InternalBoundaryRole {
  if (mod.commands.some((c) => c.className === providerClassOrToken || c.name === providerClassOrToken)) {
    return "command";
  }
  if ((mod.jobs ?? []).some((j) => j.className === providerClassOrToken || j.name === providerClassOrToken)) {
    return "job";
  }
  if (mod.controllers.some((c) => c.className === providerClassOrToken)) {
    return "controller";
  }
  return "provider";
}

export interface SourceSymbolSyntaxUsage {
  readonly symbol: string;
  readonly kind: "new-instantiation" | "inheritance";
  readonly line: number;
  readonly enclosingBoundary: InternalBoundaryRole;
}

function getDecoratorNames(node: ts.Node): string[] {
  if (!ts.canHaveDecorators(node)) return [];
  const out: string[] = [];
  for (const dec of ts.getDecorators(node) ?? []) {
    const expr = dec.expression;
    if (ts.isIdentifier(expr)) out.push(expr.text);
    else if (ts.isCallExpression(expr)) {
      if (ts.isIdentifier(expr.expression)) out.push(expr.expression.text);
      else if (ts.isPropertyAccessExpression(expr.expression)) out.push(expr.expression.name.text);
    }
  }
  return out;
}

function inferClassBoundaryRole(cls: ts.ClassDeclaration, mod?: ModuleNode): InternalBoundaryRole {
  const decs = new Set(getDecoratorNames(cls));
  if (decs.has("Controller")) return "controller";
  if (decs.has("Command")) return "command";
  if (decs.has("Job")) return "job";
  if (mod && cls.name) {
    return classifyModuleProviderBoundaryRole(mod, cls.name.text);
  }
  return "provider";
}

/**
 * Scans a TypeScript source file for `new TargetSymbol(...)` instantiations and
 * `extends` / `implements` heritage usages of restricted symbols (`Metalama 2025.1` `ReferenceKinds`).
 */
export async function scanSourceSymbolReferenceKinds(
  file: string,
  content: string,
  targetSymbols: ReadonlySet<string>,
  mod?: ModuleNode,
): Promise<readonly SourceSymbolSyntaxUsage[]> {
  if (targetSymbols.size === 0 || content.trim() === "") return [];
  let mentionsAny = false;
  for (const sym of targetSymbols) {
    if (content.includes(sym)) {
      mentionsAny = true;
      break;
    }
  }
  if (!mentionsAny) return [];

  const sf = await ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const usages: SourceSymbolSyntaxUsage[] = [];
  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  const walk = (node: ts.Node, boundary: InternalBoundaryRole): void => {
    let nextBoundary = boundary;
    if (ts.isClassDeclaration(node)) {
      nextBoundary = inferClassBoundaryRole(node, mod);
      for (const clause of node.heritageClauses ?? []) {
        for (const t of clause.types) {
          let ident = "";
          if (ts.isExpressionWithTypeArguments(t)) {
            ident = ts.isIdentifier(t.expression)
              ? t.expression.text
              : ts.isPropertyAccessExpression(t.expression)
                ? t.expression.name.text
                : "";
          } else if (ts.isTypeReferenceNode(t)) {
            ident = ts.isIdentifier(t.typeName)
              ? t.typeName.text
              : t.typeName.right.text;
          }
          if (ident && targetSymbols.has(ident)) {
            usages.push({
              symbol: ident,
              kind: "inheritance",
              line: lineOf(t),
              enclosingBoundary: nextBoundary,
            });
          }
        }
      }
    } else if (ts.isCallExpression(node)) {
      const calleeText = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : "";
      if (
        calleeText === "defineStaticAspect"
        || calleeText === "defineBoundaryAdvice"
        || calleeText === "defineInjectableAspect"
        || calleeText === "defineStaticAspectFactory"
        || calleeText === "defineInjectableAspectFactory"
      ) {
        nextBoundary = "aspect";
      }
    }

    if (ts.isNewExpression(node)) {
      const calleeIdent = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : "";
      if (calleeIdent && targetSymbols.has(calleeIdent)) {
        usages.push({
          symbol: calleeIdent,
          kind: "new-instantiation",
          line: lineOf(node),
          enclosingBoundary: nextBoundary,
        });
      }
    }

    ts.forEachChild(node, (child) => walk(child, nextBoundary));
  };

  walk(sf, "provider");
  return usages;
}

export function scanSourceSymbolReferenceKindsSync(
  file: string,
  content: string,
  targetSymbols: ReadonlySet<string>,
  mod?: ModuleNode,
): readonly SourceSymbolSyntaxUsage[] {
  if (targetSymbols.size === 0 || content.trim() === "") return [];
  let mentionsAny = false;
  for (const sym of targetSymbols) {
    if (content.includes(sym)) {
      mentionsAny = true;
      break;
    }
  }
  if (!mentionsAny) return [];

  const usages: SourceSymbolSyntaxUsage[] = [];
  const lines = content.split(/\r?\n/);
  let currentBoundary: InternalBoundaryRole = "provider";

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

    if (/^@Controller\b/.test(trimmed)) currentBoundary = "controller";
    else if (/^@Command\b/.test(trimmed)) currentBoundary = "command";
    else if (/^@Job\b/.test(trimmed)) currentBoundary = "job";
    else if (/^@Injectable\b/.test(trimmed)) currentBoundary = "provider";
    else if (/\bdefine(?:Static|Injectable|Boundary)(?:Aspect|Advice)/.test(trimmed)) {
      currentBoundary = "aspect";
    }

    const classMatch = /\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+(?:extends|implements)\s+([^{]+))?/.exec(trimmed);
    if (classMatch) {
      const clsName = classMatch[1]!;
      if (mod) {
        const classified = classifyModuleProviderBoundaryRole(mod, clsName);
        if (classified !== "provider" || currentBoundary === "provider") {
          currentBoundary = classified;
        }
      }
      const heritagePart = classMatch[2] ?? "";
      if (heritagePart) {
        for (const sym of targetSymbols) {
          if (new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(heritagePart)) {
            usages.push({
              symbol: sym,
              kind: "inheritance",
              line: idx + 1,
              enclosingBoundary: currentBoundary,
            });
          }
        }
      }
    }

    for (const sym of targetSymbols) {
      const escaped = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`\\bnew\\s+(?:[A-Za-z_$][A-Za-z0-9_$]*\\.)?${escaped}\\s*\\(`).test(trimmed)) {
        usages.push({
          symbol: sym,
          kind: "new-instantiation",
          line: idx + 1,
          enclosingBoundary: currentBoundary,
        });
      }
    }
  }
  return usages;
}

export interface ImportedFileReferenceSummary {
  readonly specifier: string;
  readonly line: number;
  readonly typeOnly: boolean;
}

function collectModuleCandidateFiles(mod: ModuleNode): string[] {
  const files = new Set<string>([
    mod.file.replaceAll("\\", "/"),
    ...mod.providers.map((p) => p.file.replaceAll("\\", "/")),
    ...mod.controllers.map((c) => c.file.replaceAll("\\", "/")),
    ...mod.commands.map((cmd) => (cmd.file ?? mod.file).replaceAll("\\", "/")),
    ...(mod.jobs ?? []).map((job) => (job.file ?? mod.file).replaceAll("\\", "/")),
  ]);
  return [...files];
}

function inferFileBoundaryRole(mod: ModuleNode, file: string): InternalBoundaryRole {
  const norm = file.replaceAll("\\", "/");
  if (mod.controllers.some((c) => c.file.replaceAll("\\", "/") === norm)) return "controller";
  if (mod.commands.some((c) => (c.file ?? "").replaceAll("\\", "/") === norm)) return "command";
  if ((mod.jobs ?? []).some((j) => (j.file ?? "").replaceAll("\\", "/") === norm)) return "job";
  return "provider";
}

export function expandDerivedTargetTokens(
  graph: ApplicationGraph,
  baseTokens: ReadonlySet<string>,
  lookupSourceContent: (file: string) => string | undefined,
): { readonly tokens: Set<string>; readonly derivedFrom: ReadonlyMap<string, string> } {
  const tokens = new Set<string>(baseTokens);
  const derivedFrom = new Map<string, string>();
  if (baseTokens.size === 0) return { tokens, derivedFrom };

  const parentToChildren = new Map<string, Set<string>>();
  const link = (parentRaw: string | undefined, childRaw: string | undefined): void => {
    const parent = parentRaw?.trim();
    const child = childRaw?.trim();
    if (!parent || !child || parent === child) return;
    let set = parentToChildren.get(parent);
    if (!set) {
      set = new Set<string>();
      parentToChildren.set(parent, set);
    }
    set.add(child);
  };

  const scannedFiles = new Set<string>();
  const heritageDeclRe = /\b(?:class|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[^{};]*>)?\s+((?:extends|implements)\s+[^{;]+?)\{/g;

  for (const mod of graph.modules) {
    for (const p of mod.providers) {
      if (p.useClass && p.useClass !== p.token) {
        link(p.useClass, p.token);
      }
      if (p.useExisting && p.useExisting !== p.token) {
        link(p.useExisting, p.token);
      }
      const clsName = p.useClass ?? p.token;
      for (const base of [...(p.extendsClasses ?? []), ...(p.implements ?? [])]) {
        link(base, clsName);
        link(base, p.token);
      }
    }
    for (const c of mod.controllers) {
      for (const base of [...(c.extendsClasses ?? []), ...(c.implements ?? [])]) {
        link(base, c.className);
      }
    }
    for (const cmd of mod.commands) {
      for (const base of [...(cmd.extendsClasses ?? []), ...(cmd.implements ?? [])]) {
        link(base, cmd.className);
      }
    }
    for (const job of mod.jobs ?? []) {
      for (const base of [...(job.extendsClasses ?? []), ...(job.implements ?? [])]) {
        link(base, job.className);
      }
    }
    for (const file of collectModuleCandidateFiles(mod)) {
      if (scannedFiles.has(file)) continue;
      scannedFiles.add(file);
      const content = lookupSourceContent(file);
      if (!content) continue;
      heritageDeclRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = heritageDeclRe.exec(content)) !== null) {
        const childName = m[1]!;
        let header = m[2]!;
        while (/<[^<>]*>/.test(header)) {
          header = header.replace(/<[^<>]*>/g, "");
        }
        for (const part of header.split(/\b(?:extends|implements)\b|,/)) {
          const leaf = part.trim().split(".").pop()?.trim();
          if (leaf && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(leaf)) {
            link(leaf, childName);
          }
        }
      }
    }
  }

  const queue: Array<{ readonly symbol: string; readonly root: string }> = [
    ...baseTokens,
  ].map((sym) => ({ symbol: sym, root: sym }));
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    const children = parentToChildren.get(current.symbol);
    if (!children) continue;
    for (const child of children) {
      if (!tokens.has(child)) {
        tokens.add(child);
        derivedFrom.set(child, current.root);
        queue.push({ symbol: child, root: current.root });
      }
    }
  }
  return { tokens, derivedFrom };
}

export function lintCanOnlyBeUsedFromRule(input: {
  readonly graph: ApplicationGraph;
  readonly rule: CanOnlyBeUsedFromArchitectureRule;
  readonly severity: "error" | "warn";
  readonly lookupSourceContent: (file: string) => string | undefined;
  readonly getFileImports: (file: string, content: string) => readonly ImportedFileReferenceSummary[];
}): Diagnostic[] {
  const { graph, rule, severity } = input;
  const diagnostics: Diagnostic[] = [];
  const canMeta = COMPILER_DIAGNOSTIC_CODES["arch-can-only-be-used-from"];
  const docsUrl = canMeta?.docsUrl;

  const targetMods = new Set(rule.targetModules ?? []);
  const baseTargetTokens = new Set(rule.targetTokens ?? []);
  const expandedTargets = rule.includeDerivedTypes
    ? expandDerivedTargetTokens(graph, baseTargetTokens, input.lookupSourceContent)
    : { tokens: baseTargetTokens, derivedFrom: new Map<string, string>() };
  const targetTokens = expandedTargets.tokens;
  const formatTokenLineage = (sym: string): string => {
    const root = expandedTargets.derivedFrom.get(sym);
    return root ? `"${sym}" (derived from "${root}")` : `"${sym}"`;
  };
  const allowedMods = new Set(rule.allowedModules ?? []);
  const allowedTags = new Set(rule.allowedTags ?? []);
  const allowedBoundaries = rule.allowedBoundaries && rule.allowedBoundaries.length > 0
    ? new Set(rule.allowedBoundaries)
    : undefined;
  const allowedRefKinds = rule.allowedReferenceKinds && rule.allowedReferenceKinds.length > 0
    ? new Set(rule.allowedReferenceKinds)
    : undefined;
  const patternRe = rule.targetImportPattern ? new RegExp(rule.targetImportPattern) : undefined;
  const hasFineGrainedGuard =
    allowedBoundaries !== undefined
    || allowedRefKinds !== undefined
    || rule.whereCaller !== undefined
    || rule.allowIntraModule === false;

  const isReferenceAuthorized = (ctx: ArchitectureReferenceContext): boolean => {
    if (targetMods.has(ctx.callerModule) && !hasFineGrainedGuard) {
      return true;
    }
    if (allowedRefKinds && allowedRefKinds.has(ctx.referenceKind)) {
      // Reference kind itself is explicitly whitelisted (e.g., allowReferenceKinds: ["type-import"])
      if (
        allowedMods.size === 0
        && allowedTags.size === 0
        && allowedBoundaries === undefined
        && rule.whereCaller === undefined
      ) {
        return true;
      }
    }
    if (allowedRefKinds && !allowedRefKinds.has(ctx.referenceKind)) {
      return false;
    }
    if (allowedBoundaries && (!ctx.callerBoundary || !allowedBoundaries.has(ctx.callerBoundary))) {
      return false;
    }
    if (rule.whereCaller) {
      return evaluateArchitectureCallerPredicate(rule.whereCaller, ctx);
    }
    if (allowedMods.size > 0 || allowedTags.size > 0) {
      const modOk =
        (targetMods.has(ctx.callerModule) && rule.allowIntraModule !== false)
        || allowedMods.has("*")
        || allowedMods.has(ctx.callerModule)
        || ctx.callerTags.some((t) => allowedTags.has(t));
      if (!modOk) return false;
      return true;
    }
    return allowedBoundaries !== undefined || allowedRefKinds !== undefined;
  };

  for (const mod of graph.modules) {
    if (mod.className === "SupaCloudRootProviders") continue;
    const modTags = mod.tags ?? [];

    for (const imp of mod.imports) {
      if (!targetMods.has(imp)) continue;
      const ctx: ArchitectureReferenceContext = {
        callerModule: mod.name,
        callerTags: modTags,
        referenceKind: "module-import",
        callerFile: mod.file,
      };
      if (isReferenceAuthorized(ctx)) continue;
      const importedNode = graph.modules.find((m) => m.name === imp);
      diagnostics.push({
        severity,
        code: "arch-can-only-be-used-from",
        errorCode: canMeta?.code ?? "SC4240",
        ...(docsUrl ? { docsUrl } : {}),
        file: mod.file,
        line: mod.line,
        message:
          rule.message
          ?? `Architecture rule "${rule.id}": module "${mod.name}" is not allowed to import restricted module "${imp}".`,
        suggestion: `Restrict access to "${imp}" callers matching allowedModules/allowedTags/whereCaller, or remove the import.`,
        fix: {
          type: "remove_module_import",
          targetFile: mod.file,
          targetModule: mod.name,
          importedModule: imp,
          ...(importedNode?.className ? { importedSymbol: importedNode.className } : {}),
        },
      });
    }

    if (targetTokens.size > 0) {
      const checkDeps = (
        ownerLabel: string,
        boundary: InternalBoundaryRole,
        deps: readonly string[],
        file: string,
        line?: number,
      ): void => {
        for (const dep of deps) {
          if (!targetTokens.has(dep)) continue;
          const ctx: ArchitectureReferenceContext = {
            callerModule: mod.name,
            callerTags: modTags,
            callerBoundary: boundary,
            referenceKind: "di-inject",
            callerFile: file,
          };
          if (isReferenceAuthorized(ctx)) continue;
          diagnostics.push({
            severity,
            code: "arch-can-only-be-used-from",
            errorCode: canMeta?.code ?? "SC4240",
            ...(docsUrl ? { docsUrl } : {}),
            file,
            ...(line !== undefined ? { line } : {}),
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": ${ownerLabel} (${boundary}) in module "${mod.name}" cannot inject restricted token ${formatTokenLineage(dep)}.`,
            suggestion: `Inject "${dep}" only from authorized modules, boundary roles, or whereCaller predicates.`,
          });
        }
      };

      for (const p of mod.providers) {
        const clsOrToken = p.useClass ?? p.token;
        const role = classifyModuleProviderBoundaryRole(mod, clsOrToken);
        const pDeps = p.useExisting ? [...p.deps, p.useExisting] : p.deps;
        const label = role === "command"
          ? `command "${clsOrToken}"`
          : role === "job"
            ? `job "${clsOrToken}"`
            : `provider "${p.token}"`;
        checkDeps(label, role, pDeps, p.file, p.line);
      }
      for (const c of mod.controllers) {
        checkDeps(`controller "${c.className}"`, "controller", c.deps, c.file);
      }
      const modWovenAspects: AspectRefNode[] = [
        ...(mod.aspects ?? []),
        ...mod.controllers.flatMap((c) => [...(c.aspects ?? []), ...c.routes.flatMap((r) => r.aspects ?? [])]),
        ...mod.commands.flatMap((cmd) => cmd.aspects ?? []),
        ...(mod.jobs ?? []).flatMap((job) => job.aspects ?? []),
      ];
      for (const asp of modWovenAspects) {
        if (asp.deps && asp.deps.length > 0) {
          checkDeps(`aspect "${asp.name}"`, "aspect", asp.deps, asp.file ?? mod.file, mod.line);
        }
      }

      for (const file of collectModuleCandidateFiles(mod)) {
        const content = input.lookupSourceContent(file);
        if (!content) continue;
        for (const usage of scanSourceSymbolReferenceKindsSync(file, content, targetTokens, mod)) {
          const ctx: ArchitectureReferenceContext = {
            callerModule: mod.name,
            callerTags: modTags,
            callerBoundary: usage.enclosingBoundary,
            referenceKind: usage.kind,
            callerFile: file,
          };
          if (isReferenceAuthorized(ctx)) continue;
          const rootFrom = expandedTargets.derivedFrom.get(usage.symbol);
          const lineageSuffix = rootFrom ? ` (derived from "${rootFrom}")` : "";
          const verb = usage.kind === "new-instantiation"
            ? `directly instantiate "new ${usage.symbol}(...)"${lineageSuffix}`
            : `extend or implement "${usage.symbol}"${lineageSuffix}`;
          diagnostics.push({
            severity,
            code: "arch-can-only-be-used-from",
            errorCode: canMeta?.code ?? "SC4240",
            ...(docsUrl ? { docsUrl } : {}),
            file,
            line: usage.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": ${usage.enclosingBoundary} in module "${mod.name}" cannot ${verb} (referenceKind: "${usage.kind}").`,
            suggestion: `Consume "${usage.symbol}" through authorized DI boundaries or update allowedReferenceKinds/whereCaller.`,
          });
        }
      }
    }

    if (patternRe) {
      for (const file of collectModuleCandidateFiles(mod)) {
        const content = input.lookupSourceContent(file);
        if (!content) continue;
        const fileRole = inferFileBoundaryRole(mod, file);
        for (const imp of input.getFileImports(file, content)) {
          if (!imp.specifier || !patternRe.test(imp.specifier)) continue;
          const refKind: ArchitectureReferenceKind = imp.typeOnly ? "type-import" : "value-import";
          const ctx: ArchitectureReferenceContext = {
            callerModule: mod.name,
            callerTags: modTags,
            callerBoundary: fileRole,
            referenceKind: refKind,
            callerFile: file,
          };
          if (isReferenceAuthorized(ctx)) continue;
          diagnostics.push({
            severity,
            code: "arch-can-only-be-used-from",
            errorCode: canMeta?.code ?? "SC4240",
            ...(docsUrl ? { docsUrl } : {}),
            file,
            line: imp.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": module "${mod.name}" (${fileRole}, ${refKind}) is not allowed to import "${imp.specifier}".`,
            suggestion: `Move this usage into an allowed module/boundary or use an allowed reference kind.`,
          });
        }
      }
    }
  }

  return diagnostics;
}

export function lintCannotBeUsedFromRule(input: {
  readonly graph: ApplicationGraph;
  readonly rule: CannotBeUsedFromArchitectureRule;
  readonly severity: "error" | "warn";
  readonly lookupSourceContent: (file: string) => string | undefined;
  readonly getFileImports: (file: string, content: string) => readonly ImportedFileReferenceSummary[];
}): Diagnostic[] {
  const { graph, rule, severity } = input;
  const diagnostics: Diagnostic[] = [];
  const cannotMeta = COMPILER_DIAGNOSTIC_CODES["arch-cannot-be-used-from"];
  const docsUrl = cannotMeta?.docsUrl;

  const targetMods = new Set(rule.targetModules ?? []);
  const baseTargetTokens = new Set(rule.targetTokens ?? []);
  const expandedTargets = rule.includeDerivedTypes
    ? expandDerivedTargetTokens(graph, baseTargetTokens, input.lookupSourceContent)
    : { tokens: baseTargetTokens, derivedFrom: new Map<string, string>() };
  const targetTokens = expandedTargets.tokens;
  const formatTokenLineage = (sym: string): string => {
    const root = expandedTargets.derivedFrom.get(sym);
    return root ? `"${sym}" (derived from "${root}")` : `"${sym}"`;
  };
  const forbiddenMods = new Set(rule.forbiddenModules ?? []);
  const forbiddenTags = new Set(rule.forbiddenTags ?? []);
  const forbiddenBoundaries = rule.forbiddenBoundaries && rule.forbiddenBoundaries.length > 0
    ? new Set(rule.forbiddenBoundaries)
    : undefined;
  const restrictedRefKinds = rule.referenceKinds && rule.referenceKinds.length > 0
    ? new Set(rule.referenceKinds)
    : undefined;
  const patternRe = rule.targetImportPattern ? new RegExp(rule.targetImportPattern) : undefined;
  const hasScopedSelector =
    forbiddenMods.size > 0
    || forbiddenTags.size > 0
    || forbiddenBoundaries !== undefined
    || restrictedRefKinds !== undefined
    || rule.whereCaller !== undefined;

  const isReferenceForbidden = (ctx: ArchitectureReferenceContext): boolean => {
    if (
      targetMods.has(ctx.callerModule)
      && rule.checkIntraModule !== true
      && forbiddenBoundaries === undefined
      && restrictedRefKinds === undefined
      && rule.whereCaller === undefined
    ) {
      return false;
    }
    if (restrictedRefKinds && !restrictedRefKinds.has(ctx.referenceKind)) {
      return false;
    }
    if (rule.whereCaller) {
      return evaluateArchitectureCallerPredicate(rule.whereCaller, ctx);
    }
    if (!hasScopedSelector) {
      return !targetMods.has(ctx.callerModule);
    }
    const modOrTagSpecified = forbiddenMods.size > 0 || forbiddenTags.size > 0;
    const modOrTagMatched = !modOrTagSpecified
      || forbiddenMods.has("*")
      || forbiddenMods.has(ctx.callerModule)
      || ctx.callerTags.some((t) => forbiddenTags.has(t));
    if (!modOrTagMatched) return false;
    if (forbiddenBoundaries) {
      return ctx.callerBoundary !== undefined && forbiddenBoundaries.has(ctx.callerBoundary);
    }
    return true;
  };

  const consumersByTarget = new Map<string, ModuleFabricAccessEdge[]>();
  for (const tMod of graph.modules) {
    if (!targetMods.has(tMod.name)) continue;
    consumersByTarget.set(tMod.name, collectModuleConsumers(graph, tMod));
  }

  for (const mod of graph.modules) {
    if (mod.className === "SupaCloudRootProviders") continue;
    const modTags = mod.tags ?? [];

    const reportedTargetMods = new Set<string>();
    for (const [targetModName, edges] of consumersByTarget.entries()) {
      const edge = edges.find((e) => e.consumer.name === mod.name);
      if (!edge) continue;
      const ctx: ArchitectureReferenceContext = {
        callerModule: mod.name,
        callerTags: modTags,
        referenceKind: "module-import",
        callerFile: mod.file,
      };
      if (!isReferenceForbidden(ctx)) continue;
      reportedTargetMods.add(targetModName);
      const importedNode = graph.modules.find((m) => m.name === targetModName);
      diagnostics.push({
        severity,
        code: "arch-cannot-be-used-from",
        errorCode: cannotMeta?.code ?? "SC4251",
        ...(docsUrl ? { docsUrl } : {}),
        file: mod.file,
        line: mod.line,
        message:
          rule.message
          ?? `Architecture rule "${rule.id}": module "${mod.name}" is forbidden from depending on module "${targetModName}".`,
        suggestion: `Remove the dependency on "${targetModName}" from "${mod.name}" or depend on an allowed domain port.`,
        ...(edge.kind === "direct-import"
          ? {
              fix: {
                type: "remove_module_import" as const,
                targetFile: mod.file,
                targetModule: mod.name,
                importedModule: targetModName,
                ...(importedNode?.className ? { importedSymbol: importedNode.className } : {}),
              },
            }
          : {}),
      });
    }

    for (const imp of mod.imports) {
      if (!targetMods.has(imp) || reportedTargetMods.has(imp)) continue;
      const ctx: ArchitectureReferenceContext = {
        callerModule: mod.name,
        callerTags: modTags,
        referenceKind: "module-import",
        callerFile: mod.file,
      };
      if (!isReferenceForbidden(ctx)) continue;
      const importedNode = graph.modules.find((m) => m.name === imp);
      diagnostics.push({
        severity,
        code: "arch-cannot-be-used-from",
        errorCode: cannotMeta?.code ?? "SC4251",
        ...(docsUrl ? { docsUrl } : {}),
        file: mod.file,
        line: mod.line,
        message:
          rule.message
          ?? `Architecture rule "${rule.id}": module "${mod.name}" is forbidden from importing module "${imp}".`,
        suggestion: `Remove "${imp}" from @Module("${mod.name}") imports.`,
        fix: {
          type: "remove_module_import",
          targetFile: mod.file,
          targetModule: mod.name,
          importedModule: imp,
          ...(importedNode?.className ? { importedSymbol: importedNode.className } : {}),
        },
      });
    }

    if (targetTokens.size > 0) {
      const checkForbiddenDeps = (
        ownerLabel: string,
        boundary: InternalBoundaryRole,
        deps: readonly string[],
        file: string,
        line?: number,
      ): void => {
        for (const dep of deps) {
          if (!targetTokens.has(dep)) continue;
          const ctx: ArchitectureReferenceContext = {
            callerModule: mod.name,
            callerTags: modTags,
            callerBoundary: boundary,
            referenceKind: "di-inject",
            callerFile: file,
          };
          if (!isReferenceForbidden(ctx)) continue;
          diagnostics.push({
            severity,
            code: "arch-cannot-be-used-from",
            errorCode: cannotMeta?.code ?? "SC4251",
            ...(docsUrl ? { docsUrl } : {}),
            file,
            ...(line !== undefined ? { line } : {}),
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": ${ownerLabel} (${boundary}) in module "${mod.name}" is forbidden from injecting token ${formatTokenLineage(dep)}.`,
            suggestion: `Decouple ${ownerLabel} in "${mod.name}" from forbidden token "${dep}".`,
          });
        }
      };

      for (const p of mod.providers) {
        const clsOrToken = p.useClass ?? p.token;
        const role = classifyModuleProviderBoundaryRole(mod, clsOrToken);
        const pDeps = p.useExisting ? [...p.deps, p.useExisting] : p.deps;
        const label = role === "command"
          ? `command "${clsOrToken}"`
          : role === "job"
            ? `job "${clsOrToken}"`
            : `provider "${p.token}"`;
        checkForbiddenDeps(label, role, pDeps, p.file, p.line);
      }
      for (const c of mod.controllers) {
        checkForbiddenDeps(`controller "${c.className}"`, "controller", c.deps, c.file);
      }
      const modWovenAspects: AspectRefNode[] = [
        ...(mod.aspects ?? []),
        ...mod.controllers.flatMap((c) => [...(c.aspects ?? []), ...c.routes.flatMap((r) => r.aspects ?? [])]),
        ...mod.commands.flatMap((cmd) => cmd.aspects ?? []),
        ...(mod.jobs ?? []).flatMap((job) => job.aspects ?? []),
      ];
      for (const asp of modWovenAspects) {
        if (asp.deps && asp.deps.length > 0) {
          checkForbiddenDeps(`aspect "${asp.name}"`, "aspect", asp.deps, asp.file ?? mod.file, mod.line);
        }
      }

      for (const file of collectModuleCandidateFiles(mod)) {
        const content = input.lookupSourceContent(file);
        if (!content) continue;
        for (const usage of scanSourceSymbolReferenceKindsSync(file, content, targetTokens, mod)) {
          const ctx: ArchitectureReferenceContext = {
            callerModule: mod.name,
            callerTags: modTags,
            callerBoundary: usage.enclosingBoundary,
            referenceKind: usage.kind,
            callerFile: file,
          };
          if (!isReferenceForbidden(ctx)) continue;
          const rootFrom = expandedTargets.derivedFrom.get(usage.symbol);
          const lineageSuffix = rootFrom ? ` (derived from "${rootFrom}")` : "";
          const verb = usage.kind === "new-instantiation"
            ? `instantiating "new ${usage.symbol}(...)"${lineageSuffix}`
            : `extending/implementing "${usage.symbol}"${lineageSuffix}`;
          diagnostics.push({
            severity,
            code: "arch-cannot-be-used-from",
            errorCode: cannotMeta?.code ?? "SC4251",
            ...(docsUrl ? { docsUrl } : {}),
            file,
            line: usage.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": ${usage.enclosingBoundary} in module "${mod.name}" is forbidden from ${verb} (referenceKind: "${usage.kind}").`,
            suggestion: `Inject "${usage.symbol}" via its governed DI port instead of ${verb}.`,
          });
        }
      }
    }

    if (patternRe) {
      for (const file of collectModuleCandidateFiles(mod)) {
        const content = input.lookupSourceContent(file);
        if (!content) continue;
        const fileRole = inferFileBoundaryRole(mod, file);
        for (const imp of input.getFileImports(file, content)) {
          if (!imp.specifier || !patternRe.test(imp.specifier)) continue;
          const refKind: ArchitectureReferenceKind = imp.typeOnly ? "type-import" : "value-import";
          const ctx: ArchitectureReferenceContext = {
            callerModule: mod.name,
            callerTags: modTags,
            callerBoundary: fileRole,
            referenceKind: refKind,
            callerFile: file,
          };
          if (!isReferenceForbidden(ctx)) continue;
          diagnostics.push({
            severity,
            code: "arch-cannot-be-used-from",
            errorCode: cannotMeta?.code ?? "SC4251",
            ...(docsUrl ? { docsUrl } : {}),
            file,
            line: imp.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": module "${mod.name}" (${fileRole}, ${refKind}) is forbidden from importing "${imp.specifier}".`,
            suggestion: `Remove the forbidden import "${imp.specifier}" from module "${mod.name}".`,
          });
        }
      }
    }
  }

  return diagnostics;
}
