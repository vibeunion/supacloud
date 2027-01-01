/**
 * `Metalama.Extensions.Architecture.Aspects.InternalOnlyImplementAttribute` & `Metalama 2027.0`
 * `INamedType.IsClosed` (`#1939`) compile-time enforcement (`SC4258` `internal-only-implement-violation`)
 * plus `DerivedTypesMustRespectRegexNamingConventionAttribute` (`SC4243`).
 *
 * Allows external modules to freely import, reference, and DI-inject a public port interface or
 * base class while forbidding unauthorized cross-module `implements` or `extends`.
 */
import * as ts from "@supacloud/db/typescript";
import type { SourceTextFile } from "./architecture-governance";
import type { ApplicationGraph, Diagnostic, ModuleNode } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

export interface ClosedImplementationContract {
  readonly symbol: string;
  readonly kind: "interface" | "class";
  readonly file: string;
  readonly line: number;
  readonly ownerModule?: ModuleNode;
  readonly reason?: string;
  readonly allowModules?: readonly string[];
  readonly allowTags?: readonly string[];
}

export interface InternalOnlyImplementArchitectureRule {
  readonly id: string;
  readonly kind: "internal-only-implement";
  /** Target interface(s) or base class name(s) whose `implements` / `extends` is restricted. */
  readonly contracts: readonly string[];
  /** Optional owning module name (automatically permitted alongside `allowModules` / `allowTags`). */
  readonly ownerModule?: string;
  readonly allowModules?: readonly string[];
  readonly allowTags?: readonly string[];
  readonly severity?: "error" | "warn";
  readonly message?: string;
}

export interface DerivedNamingConventionArchitectureRule {
  readonly id: string;
  readonly kind: "derived-naming-convention";
  /** Base interface(s) or base class name(s) triggering derived type naming checks. */
  readonly baseContracts: readonly string[];
  readonly modules?: readonly string[];
  readonly matchTags?: readonly string[];
  readonly pattern?: string;
  readonly prefix?: string;
  readonly suffix?: string;
  readonly severity?: "error" | "warn";
  readonly message?: string;
}

function normalizeRelPath(raw: string | undefined): string {
  return (raw ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^src\//, "");
}

function dirOfPath(normPath: string): string {
  const idx = normPath.lastIndexOf("/");
  return idx === -1 ? "" : normPath.slice(0, idx);
}

function findOwningModuleForFile(graph: ApplicationGraph, file: string): ModuleNode | undefined {
  const norm = normalizeRelPath(file);
  let bestMatch: { readonly mod: ModuleNode; readonly dirLen: number } | undefined;
  for (const mod of graph.modules) {
    if (mod.className === "SupaCloudRootProviders") continue;
    const modNorm = normalizeRelPath(mod.file);
    if (modNorm === norm) return mod;
    for (const p of mod.providers) {
      if (normalizeRelPath(p.file) === norm) return mod;
    }
    for (const c of mod.controllers) {
      if (normalizeRelPath(c.file) === norm) return mod;
    }
    for (const cmd of mod.commands) {
      if (cmd.file && normalizeRelPath(cmd.file) === norm) return mod;
    }
    for (const job of mod.jobs ?? []) {
      if (job.file && normalizeRelPath(job.file) === norm) return mod;
    }
    const modDir = dirOfPath(modNorm);
    if (modDir && (norm === modDir || norm.startsWith(`${modDir}/`))) {
      if (!bestMatch || modDir.length > bestMatch.dirLen) {
        bestMatch = { mod, dirLen: modDir.length };
      }
    }
  }
  return bestMatch?.mod;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function readObjStringProp(obj: ts.ObjectLiteralExpression, key: string): string | undefined {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop)
      && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
      && prop.name.text === key
    ) {
      const val = unwrapExpr(prop.initializer);
      if (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) {
        return val.text.trim();
      }
    }
  }
  return undefined;
}

function readObjStringArrayProp(obj: ts.ObjectLiteralExpression, key: string): string[] | undefined {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop)
      && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
      && prop.name.text === key
    ) {
      const val = unwrapExpr(prop.initializer);
      if (!ts.isArrayLiteralExpression(val)) return undefined;
      const out: string[] = [];
      for (const el of val.elements) {
        if (ts.isSpreadElement(el)) continue;
        const u = unwrapExpr(el);
        if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
          const t = u.text.trim();
          if (t.length > 0) out.push(t);
        }
      }
      return out;
    }
  }
  return undefined;
}

function extractJsDocTagComment(tag: ts.JSDocTag): string {
  const raw: unknown = tag.comment;
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) {
    return raw.map((part: { readonly text?: string }) => part.text ?? "").join("").trim();
  }
  return "";
}

function extractClosedFromNode(
  node: ts.ClassDeclaration | ts.InterfaceDeclaration,
  sf: ts.SourceFile,
  sourceText: string,
): { readonly reason?: string; readonly allowModules?: readonly string[]; readonly allowTags?: readonly string[] } | undefined {
  if (ts.isClassDeclaration(node)) {
    const rawDecorators: ts.Decorator[] = [];
    const seenDecs = new Set<ts.Decorator>();
    if (ts.canHaveDecorators(node)) {
      for (const d of ts.getDecorators(node) ?? []) {
        if (!seenDecs.has(d)) {
          seenDecs.add(d);
          rawDecorators.push(d);
        }
      }
    }
    for (const mod of node.modifiers ?? []) {
      if (ts.isDecorator(mod) && !seenDecs.has(mod)) {
        seenDecs.add(mod);
        rawDecorators.push(mod);
      }
    }
    for (const dec of rawDecorators) {
      const expr = dec.expression;
      if (ts.isIdentifier(expr) && (expr.text === "Closed" || expr.text === "InternalOnlyImplement")) {
        return {};
      }
      if (ts.isCallExpression(expr)) {
        const callee = expr.expression;
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : "";
        if (name === "Closed" || name === "InternalOnlyImplement") {
          const arg0 = expr.arguments[0] ? unwrapExpr(expr.arguments[0]) : undefined;
          if (!arg0) return {};
          if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
            const r = arg0.text.trim();
            return r ? { reason: r } : {};
          }
          if (ts.isObjectLiteralExpression(arg0)) {
            const reason = readObjStringProp(arg0, "reason");
            const allowModules = readObjStringArrayProp(arg0, "allowModules");
            const allowTags = readObjStringArrayProp(arg0, "allowTags");
            return {
              ...(reason ? { reason } : {}),
              ...(allowModules && allowModules.length > 0 ? { allowModules } : {}),
              ...(allowTags && allowTags.length > 0 ? { allowTags } : {}),
            };
          }
          return {};
        }
      }
    }
  }

  for (const tag of ts.getJSDocTags(node)) {
    const tagName = tag.tagName.text;
    if (tagName === "internalImplement" || tagName === "internalOnlyImplement" || tagName === "closed") {
      const comment = extractJsDocTagComment(tag);
      return comment ? { reason: comment } : {};
    }
  }

  // Fallback for standalone source files where JSDoc comment trivia is unattached to JSDoc AST tags
  const fullStart = Math.max(0, node.pos);
  const start = Math.max(fullStart, node.getStart(sf));
  const leadingTrivia = sourceText.slice(fullStart, start);
  const jsDocMatch = /\/\*\*[\s\S]*?@(?:internalImplement|internalOnlyImplement|closed)\b([^\n*]*)/i.exec(leadingTrivia);
  if (jsDocMatch) {
    const reason = (jsDocMatch[1] ?? "").replace(/\*+\/\s*$/, "").trim();
    return reason ? { reason } : {};
  }

  return undefined;
}

interface DiscoveredClassHeritage {
  readonly className: string;
  readonly file: string;
  readonly line: number;
  readonly module?: ModuleNode;
  readonly extendsNames: readonly string[];
  readonly implementsNames: readonly string[];
}

function heritageTypeSymbolName(typeNode: ts.ExpressionWithTypeArguments | ts.TypeReferenceNode): string | undefined {
  if (ts.isExpressionWithTypeArguments(typeNode) && typeNode.expression) {
    const cur = unwrapExpr(typeNode.expression);
    if (ts.isIdentifier(cur)) return cur.text;
    if (ts.isPropertyAccessExpression(cur)) return cur.name.text;
  }
  const maybeRef = typeNode as unknown as { readonly typeName?: ts.EntityName };
  if (maybeRef.typeName) {
    if (ts.isIdentifier(maybeRef.typeName)) return maybeRef.typeName.text;
    if (ts.isQualifiedName(maybeRef.typeName)) return maybeRef.typeName.right.text;
  }
  return undefined;
}

async function scanClosedContractsAndClassHeritages(
  graph: ApplicationGraph,
  sourceFiles: readonly SourceTextFile[],
): Promise<{
  readonly closedContracts: Map<string, ClosedImplementationContract>;
  readonly classes: DiscoveredClassHeritage[];
}> {
  const closedContracts = new Map<string, ClosedImplementationContract>();
  const classes: DiscoveredClassHeritage[] = [];

  for (const src of sourceFiles) {
    const norm = src.file.replaceAll("\\", "/").replace(/^\.\//, "");
    if (
      /(?:^|\/)(?:generated|dist|node_modules|web|client|browser|frontend)\//.test(norm)
      || /\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)
      || /\.(?:svelte|vue)$/.test(norm)
    ) {
      continue;
    }

    const sf = await ts.createSourceFile(src.file, src.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const ownerMod = findOwningModuleForFile(graph, src.file);

    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) && node.name) {
        const closed = extractClosedFromNode(node, sf, src.content);
        if (closed) {
          const line = sf.getLineAndCharacterOfPosition(node.name.getStart(sf)).line + 1;
          closedContracts.set(node.name.text, {
            symbol: node.name.text,
            kind: "interface",
            file: src.file,
            line,
            ...(ownerMod ? { ownerModule: ownerMod } : {}),
            ...closed,
          });
        }
      } else if (ts.isClassDeclaration(node) && node.name) {
        const line = sf.getLineAndCharacterOfPosition(node.name.getStart(sf)).line + 1;
        const closed = extractClosedFromNode(node, sf, src.content);
        if (closed) {
          closedContracts.set(node.name.text, {
            symbol: node.name.text,
            kind: "class",
            file: src.file,
            line,
            ...(ownerMod ? { ownerModule: ownerMod } : {}),
            ...closed,
          });
        }
        const extendsNames: string[] = [];
        const implementsNames: string[] = [];
        for (const clause of node.heritageClauses ?? []) {
          for (const typeNode of clause.types) {
            const sym = heritageTypeSymbolName(typeNode);
            if (!sym) continue;
            if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
              extendsNames.push(sym);
            } else if (clause.token === ts.SyntaxKind.ImplementsKeyword) {
              implementsNames.push(sym);
            }
          }
        }
        if (extendsNames.length > 0 || implementsNames.length > 0) {
          classes.push({
            className: node.name.text,
            file: src.file,
            line,
            ...(ownerMod ? { module: ownerMod } : {}),
            extendsNames,
            implementsNames,
          });
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  return { closedContracts, classes };
}

function isImplementorAuthorized(
  implementorMod: ModuleNode | undefined,
  implementorFile: string,
  ownerMod: ModuleNode | undefined,
  ownerFile: string | undefined,
  allowModules: readonly string[] | undefined,
  allowTags: readonly string[] | undefined,
): boolean {
  if (ownerMod && implementorMod && ownerMod.name === implementorMod.name) {
    return true;
  }
  if (!ownerMod && ownerFile) {
    const ownerDir = dirOfPath(normalizeRelPath(ownerFile));
    const implDir = dirOfPath(normalizeRelPath(implementorFile));
    if (ownerDir && (implDir === ownerDir || implDir.startsWith(`${ownerDir}/`))) {
      return true;
    }
  }
  if (implementorMod) {
    if (
      allowModules
      && (allowModules.includes("*")
        || allowModules.includes(implementorMod.name)
        || allowModules.includes(implementorMod.className))
    ) {
      return true;
    }
    if (allowTags && (implementorMod.tags ?? []).some((t) => allowTags.includes(t))) {
      return true;
    }
  }
  return false;
}

/**
 * Enforces `@Closed()`, JSDoc `@internalImplement`, and `ArchitectureRule`
 * `kind: "internal-only-implement"` (`SC4258`) across source files.
 */
export async function validateClosedAndInternalImplementContracts(input: {
  readonly graph: ApplicationGraph;
  readonly sourceFiles: readonly SourceTextFile[];
  readonly rules?: readonly InternalOnlyImplementArchitectureRule[];
}): Promise<Diagnostic[]> {
  const { closedContracts, classes } = await scanClosedContractsAndClassHeritages(
    input.graph,
    input.sourceFiles,
  );
  const rules = input.rules ?? [];
  if (closedContracts.size === 0 && rules.length === 0) {
    return [];
  }

  const meta = COMPILER_DIAGNOSTIC_CODES["internal-only-implement-violation"];
  const diagnostics: Diagnostic[] = [];
  const reported = new Set<string>();

  for (const cls of classes) {
    const heritageEntries: Array<{ readonly symbol: string; readonly verb: "implements" | "extends" }> = [
      ...cls.implementsNames.map((symbol) => ({ symbol, verb: "implements" as const })),
      ...cls.extendsNames.map((symbol) => ({ symbol, verb: "extends" as const })),
    ];

    for (const entry of heritageEntries) {
      // 1. Check decorator `@Closed()` / JSDoc `@internalImplement`
      const contract = closedContracts.get(entry.symbol);
      if (contract) {
        const authorized = isImplementorAuthorized(
          cls.module,
          cls.file,
          contract.ownerModule,
          contract.file,
          contract.allowModules,
          contract.allowTags,
        );
        if (!authorized) {
          const key = `${cls.file}:${String(cls.line)}:${cls.className}:${entry.symbol}`;
          if (!reported.has(key)) {
            reported.add(key);
            const ownerLabel = contract.ownerModule?.name ?? (dirOfPath(normalizeRelPath(contract.file)) || contract.file);
            const reasonSuffix = contract.reason ? ` (${contract.reason})` : "";
            const modPrefix = cls.module ? ` in module "${cls.module.name}"` : "";
            diagnostics.push({
              severity: "error",
              code: "internal-only-implement-violation",
              errorCode: meta?.code ?? "SC4258",
              ...(meta ? { docsUrl: meta.docsUrl } : {}),
              file: cls.file,
              line: cls.line,
              message: `Class "${cls.className}"${modPrefix} ${entry.verb} closed/internal-implement ${contract.kind} "${entry.symbol}"${reasonSuffix} owned by "${ownerLabel}". External modules may reference or inject "${entry.symbol}", but cannot implement or extend it.`,
              suggestion: `Consume "${entry.symbol}" via constructor DI rather than implementing/extending it outside "${ownerLabel}", or authorize "${cls.module?.name ?? "consumer"}" in allowModules/allowTags.`,
            });
          }
        }
      }

      // 2. Check declarative `ArchitectureRule` (`kind: "internal-only-implement"`)
      for (const rule of rules) {
        if (!rule.contracts.includes(entry.symbol)) continue;
        const ownerMod = rule.ownerModule
          ? input.graph.modules.find((m) => m.name === rule.ownerModule || m.className === rule.ownerModule)
          : closedContracts.get(entry.symbol)?.ownerModule;
        const authorized = isImplementorAuthorized(
          cls.module,
          cls.file,
          ownerMod,
          undefined,
          rule.allowModules,
          rule.allowTags,
        );
        if (authorized) continue;
        const key = `rule:${rule.id}:${cls.file}:${String(cls.line)}:${cls.className}:${entry.symbol}`;
        if (reported.has(key)) continue;
        reported.add(key);
        const modPrefix = cls.module ? ` in module "${cls.module.name}"` : "";
        diagnostics.push({
          severity: rule.severity ?? "error",
          code: "internal-only-implement-violation",
          errorCode: meta?.code ?? "SC4258",
          ...(meta ? { docsUrl: meta.docsUrl } : {}),
          file: cls.file,
          line: cls.line,
          message:
            rule.message
            ?? `Architecture rule "${rule.id}": class "${cls.className}"${modPrefix} ${entry.verb} restricted contract "${entry.symbol}", which may only be implemented/extended by [${[...(rule.ownerModule ? [rule.ownerModule] : []), ...(rule.allowModules ?? []), ...(rule.allowTags ?? []).map((t) => `tag:${t}`)].join(", ") || "its owning module"}].`,
          suggestion: `Inject "${entry.symbol}" as an abstract port instead of implementing/extending it in "${cls.module?.name ?? cls.file}", or add "${cls.module?.name ?? ""}" to allowModules.`,
        });
      }
    }
  }

  return diagnostics;
}

/**
 * Synchronous graph- + regex-assisted `derived-naming-convention` check for `lintArchitectureRules`
 * (`Metalama.Extensions.Architecture.Aspects.DerivedTypesMustRespectRegexNamingConventionAttribute` -> `SC4243`).
 */
export function lintDerivedNamingConventionRule(input: {
  readonly graph: ApplicationGraph;
  readonly rule: DerivedNamingConventionArchitectureRule;
  readonly sourceFiles?: readonly SourceTextFile[];
}): Diagnostic[] {
  const { graph, rule } = input;
  const severity = rule.severity ?? "error";
  const baseSet = new Set(rule.baseContracts);
  const patternRe = rule.pattern ? new RegExp(rule.pattern) : undefined;
  const diagnostics: Diagnostic[] = [];
  const reported = new Set<string>();

  const checkDerivedClass = (
    className: string,
    matchedBase: string,
    modName: string | undefined,
    file: string,
    line?: number,
  ): void => {
    const failedPrefix = rule.prefix !== undefined && !className.startsWith(rule.prefix);
    const failedSuffix = rule.suffix !== undefined && !className.endsWith(rule.suffix);
    const failedPattern = patternRe !== undefined && !patternRe.test(className);
    if (!failedPrefix && !failedSuffix && !failedPattern) return;
    const dedup = `${file}:${className}:${matchedBase}`;
    if (reported.has(dedup)) return;
    reported.add(dedup);
    const expectations: string[] = [];
    if (rule.prefix !== undefined) expectations.push(`prefix "${rule.prefix}"`);
    if (rule.suffix !== undefined) expectations.push(`suffix "${rule.suffix}"`);
    if (rule.pattern !== undefined) expectations.push(`pattern /${rule.pattern}/`);
    const modClause = modName ? ` in module "${modName}"` : "";
    diagnostics.push({
      severity,
      code: "arch-naming-convention",
      errorCode: "SC4243",
      docsUrl: "https://supacloud.dev/errors/SC4243",
      file,
      ...(line !== undefined ? { line } : {}),
      message:
        rule.message
        ?? `Architecture rule "${rule.id}": class "${className}"${modClause} deriving from "${matchedBase}" violates derived naming convention (${expectations.join(", ")}).`,
      suggestion: `Rename "${className}" to match ${expectations.join(", ")}.`,
    });
  };

  for (const mod of graph.modules) {
    if (mod.className === "SupaCloudRootProviders") continue;
    if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
    if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;

    for (const ctrl of mod.controllers) {
      for (const base of [...(ctrl.implements ?? []), ...(ctrl.extendsClasses ?? [])]) {
        if (baseSet.has(base)) checkDerivedClass(ctrl.className, base, mod.name, ctrl.file);
      }
    }
    for (const cmd of mod.commands) {
      for (const base of [...(cmd.implements ?? []), ...(cmd.extendsClasses ?? [])]) {
        if (baseSet.has(base)) checkDerivedClass(cmd.className, base, mod.name, cmd.file ?? mod.file, cmd.line ?? mod.line);
      }
    }
    for (const job of mod.jobs ?? []) {
      for (const base of [...(job.implements ?? []), ...(job.extendsClasses ?? [])]) {
        if (baseSet.has(base)) checkDerivedClass(job.className, base, mod.name, job.file ?? mod.file, job.line ?? mod.line);
      }
    }
    for (const prov of mod.providers) {
      if (prov.kind !== "class") continue;
      const clsName = prov.useClass ?? prov.token;
      for (const base of [...(prov.implements ?? []), ...(prov.extendsClasses ?? [])]) {
        if (baseSet.has(base)) checkDerivedClass(clsName, base, mod.name, prov.file, prov.line);
      }
    }
  }

  // Also scan raw source files for plain helper/domain classes implementing/extending `baseContracts`
  const classHeritageRe = /\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[^>]+>)?(?:\s+extends\s+([A-Za-z_$][A-Za-z0-9_$.]*))?(?:\s+implements\s+([^{]+))?\s*\{/g;
  for (const src of input.sourceFiles ?? []) {
    const norm = src.file.replaceAll("\\", "/").replace(/^\.\//, "");
    if (/\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)) continue;
    const ownerMod = findOwningModuleForFile(graph, src.file);
    if (rule.modules && rule.modules.length > 0 && (!ownerMod || !rule.modules.includes(ownerMod.name))) continue;
    if (
      rule.matchTags
      && rule.matchTags.length > 0
      && (!ownerMod || !rule.matchTags.some((t) => (ownerMod.tags ?? []).includes(t)))
    ) {
      continue;
    }
    classHeritageRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = classHeritageRe.exec(src.content)) !== null) {
      const clsName = m[1]!;
      const candidates: string[] = [];
      if (m[2]) {
        const extLeaf = m[2].split(".").pop()?.trim();
        if (extLeaf) candidates.push(extLeaf);
      }
      if (m[3]) {
        for (const rawPart of m[3].split(",")) {
          const cleaned = rawPart.replace(/<[^>]*>/g, "").trim().split(".").pop()?.trim();
          if (cleaned) candidates.push(cleaned);
        }
      }
      for (const base of candidates) {
        if (baseSet.has(base)) {
          const line = src.content.slice(0, m.index).split("\n").length;
          checkDerivedClass(clsName, base, ownerMod?.name, src.file, line);
        }
      }
    }
  }

  return diagnostics;
}

export function validateWave6ArchitectureRule(rule: Record<string, unknown>, isStrings: (v: unknown) => boolean): void {
  if (rule["kind"] === "internal-only-implement") {
    if (!isStrings(rule["contracts"]) || (rule["contracts"] as unknown[]).length === 0) {
      throw new Error(`architectureRules "${String(rule["id"])}" contracts must be a non-empty array of contract names.`);
    }
    for (const listKey of ["allowModules", "allowTags"] as const) {
      if (rule[listKey] !== undefined && !isStrings(rule[listKey])) {
        throw new Error(`architectureRules "${String(rule["id"])}" ${listKey} must be an array of non-empty strings.`);
      }
    }
    if (rule["ownerModule"] !== undefined && (typeof rule["ownerModule"] !== "string" || !rule["ownerModule"].trim())) {
      throw new Error(`architectureRules "${String(rule["id"])}" ownerModule must be a non-empty string.`);
    }
  } else if (rule["kind"] === "derived-naming-convention") {
    if (!isStrings(rule["baseContracts"]) || (rule["baseContracts"] as unknown[]).length === 0) {
      throw new Error(`architectureRules "${String(rule["id"])}" baseContracts must be a non-empty array of contract names.`);
    }
    for (const listKey of ["modules", "matchTags"] as const) {
      if (rule[listKey] !== undefined && !isStrings(rule[listKey])) {
        throw new Error(`architectureRules "${String(rule["id"])}" ${listKey} must be an array of non-empty strings.`);
      }
    }
    const hasPred = (typeof rule["prefix"] === "string" && rule["prefix"].length > 0) || (typeof rule["suffix"] === "string" && rule["suffix"].length > 0) || (typeof rule["pattern"] === "string" && rule["pattern"].length > 0);
    if (!hasPred) throw new Error(`architectureRules "${String(rule["id"])}" must declare at least one of prefix, suffix, or pattern.`);
    if (typeof rule["pattern"] === "string") {
      try { new RegExp(rule["pattern"]); } catch (err) { throw new Error(`architectureRules "${String(rule["id"])}" has invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`); }
    }
  } else if (rule["kind"] === "can-only-be-used-from" || rule["kind"] === "cannot-be-used-from") {
    if (rule["includeDerivedTypes"] !== undefined && typeof rule["includeDerivedTypes"] !== "boolean") {
      throw new Error(`architectureRules "${String(rule["id"])}" includeDerivedTypes must be a boolean when provided.`);
    }
  }
}
