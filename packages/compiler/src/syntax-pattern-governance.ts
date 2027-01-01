/**
 * `Metalama.Extensions.Validation` + `Metalama.Extensions.CodeFixes` compile-time
 * AST Syntax-Pattern Architecture Rule (`SC4256` `arch-syntax-pattern-violation`).
 *
 * Evaluates structural TypeScript AST patterns containing `$(name)` metavariables
 * across matched modules/controllers using the multi-threaded Rust Oxc engine
 * (`crates/app-compiler`, `ops.syntaxPattern`) with a pure-JS `@babel/parser` fallback,
 * supports `where` regex constraints on bound `$(name)` captures, and emits deterministic
 * `replace_syntax_pattern` AST QuickFixes when `replaceWith` is declared.
 */
import { parse as babelParse, type ParseResult, type ParserPlugin } from "@babel/parser";
import * as ts from "@supacloud/db/typescript";
import { runRustSyntaxPatternBatchSync, type RustBatchSourceFile } from "./rust-ast-engine";
import type { SyntaxPatternMatch } from "./syntax-pattern-search";
import type { ApplicationGraph, Diagnostic } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

export interface SyntaxPatternRuleConfig {
  readonly id?: string;
  /** Structural TypeScript AST pattern with optional `$(name)` metavariables (e.g. `new Date()` or `JSON.parse($(raw))`). */
  readonly pattern: string;
  /** Optional regex constraints on captured `$(name)` metavariables; matches fire only when every constraint matches. */
  readonly where?: Readonly<Record<string, string>>;
  /** Optional custom diagnostic message (supports `$(name)` metavariable interpolation). */
  readonly message?: string;
  /** Optional fix suggestion hint (supports `$(name)` metavariable interpolation). */
  readonly suggestion?: string;
  /** Optional replacement code template interpolating `$(name)` captures (`replace_syntax_pattern` QuickFix). */
  readonly replaceWith?: string;
  /** Optional regex patterns narrowing target file paths. */
  readonly includeFiles?: readonly string[];
  /** Optional regex patterns excluding target file paths. */
  readonly excludeFiles?: readonly string[];
  readonly severity?: "error" | "warn";
}

export interface SyntaxPatternArchitectureRule {
  readonly id: string;
  readonly kind: "syntax-pattern";
  readonly modules?: readonly string[];
  readonly matchTags?: readonly string[];
  readonly controllers?: readonly string[];
  readonly pattern: string;
  readonly where?: Readonly<Record<string, string>>;
  readonly message?: string;
  readonly suggestion?: string;
  readonly replaceWith?: string;
  readonly includeFiles?: readonly string[];
  readonly excludeFiles?: readonly string[];
  readonly severity?: "error" | "warn";
}

const META_PREFIX = "__sc_meta_";
const META_SUFFIX = "__";
const META_TOKEN_RE = /\$\(([A-Za-z_][A-Za-z0-9_]*)(?::[A-Za-z_][A-Za-z0-9_]*)?\)/g;

const BABEL_SKIP_KEYS = new Set<string>([
  "loc",
  "start",
  "end",
  "extra",
  "comments",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "range",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v.trim().length > 0);
}

function assertValidRegex(pattern: unknown, label: string): void {
  if (typeof pattern !== "string" || !pattern.trim()) {
    throw new Error(`${label} must be a non-empty regex pattern string.`);
  }
  try {
    void new RegExp(pattern);
  } catch {
    throw new Error(`${label} contains an invalid regular expression: ${JSON.stringify(pattern)}.`);
  }
}

export function validateSyntaxPatternRuleObject(rule: Record<string, unknown>, label: string, requireId: boolean): void {
  const allowedKeys = new Set([
    "id",
    "kind",
    "modules",
    "matchTags",
    "controllers",
    "pattern",
    "where",
    "message",
    "suggestion",
    "replaceWith",
    "includeFiles",
    "excludeFiles",
    "severity",
  ]);
  for (const k of Object.keys(rule)) {
    if (!allowedKeys.has(k)) {
      throw new Error(`${label} contains unsupported property "${k}".`);
    }
  }
  if (requireId && (typeof rule["id"] !== "string" || !rule["id"].trim())) {
    throw new Error(`${label} requires a non-empty string id.`);
  }
  if (rule["id"] !== undefined && (typeof rule["id"] !== "string" || !rule["id"].trim())) {
    throw new Error(`${label}.id must be a non-empty string.`);
  }
  if (typeof rule["pattern"] !== "string" || !rule["pattern"].trim()) {
    throw new Error(`${label} requires a non-empty AST pattern string.`);
  }
  for (const arrKey of ["modules", "matchTags", "controllers", "includeFiles", "excludeFiles"] as const) {
    if (rule[arrKey] !== undefined && !isNonEmptyStrings(rule[arrKey])) {
      throw new Error(`${label}.${arrKey} must be a non-empty string array.`);
    }
  }
  for (const rxArrKey of ["includeFiles", "excludeFiles"] as const) {
    const arr = rule[rxArrKey];
    if (Array.isArray(arr)) {
      for (const pat of arr) assertValidRegex(pat, `${label}.${rxArrKey}`);
    }
  }
  if (rule["where"] !== undefined) {
    if (!isPlainRecord(rule["where"]) || Object.keys(rule["where"]).length === 0) {
      throw new Error(`${label}.where must be a non-empty record mapping metavariable names to regex strings.`);
    }
    for (const [varName, rx] of Object.entries(rule["where"])) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
        throw new Error(`${label}.where key "${varName}" must be a valid metavariable identifier.`);
      }
      assertValidRegex(rx, `${label}.where.${varName}`);
    }
  }
  for (const strKey of ["message", "suggestion", "replaceWith"] as const) {
    if (rule[strKey] !== undefined && (typeof rule[strKey] !== "string" || !rule[strKey].trim())) {
      throw new Error(`${label}.${strKey} must be a non-empty string.`);
    }
  }
  if (rule["severity"] !== undefined && rule["severity"] !== "error" && rule["severity"] !== "warn") {
    throw new Error(`${label}.severity must be "error" or "warn".`);
  }
}

export function validateSyntaxPatternsArrayConfig(raw: unknown, label: string): void {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label}.syntaxPatterns must be a non-empty array of syntax pattern rules.`);
  }
  for (const [idx, item] of (raw as unknown[]).entries()) {
    if (!isPlainRecord(item)) {
      throw new Error(`${label}.syntaxPatterns[${idx}] must be a plain object.`);
    }
    validateSyntaxPatternRuleObject(item, `${label}.syntaxPatterns[${idx}]`, false);
  }
}

export function parseSyntaxPatternsAst(
  expr: ts.Expression,
  reportInvalid: (node: ts.Node, message: string) => void,
  label: string,
): SyntaxPatternRuleConfig[] | null {
  if (!ts.isArrayLiteralExpression(expr) || expr.elements.length === 0) {
    reportInvalid(expr, `${label}.syntaxPatterns 必须是非空静态数组`);
    return null;
  }
  const out: SyntaxPatternRuleConfig[] = [];
  for (const [idx, el] of expr.elements.entries()) {
    const itemLabel = `${label}.syntaxPatterns[${idx}]`;
    if (!ts.isObjectLiteralExpression(el)) {
      reportInvalid(el, `${itemLabel} 必须是静态对象字面量`);
      return null;
    }
    const obj: Record<string, unknown> = {};
    for (const prop of el.properties) {
      if (!ts.isPropertyAssignment(prop) || ts.isComputedPropertyName(prop.name)) {
        reportInvalid(prop, `${itemLabel} 仅支持显式静态属性赋值`);
        return null;
      }
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : "";
      const init = prop.initializer;
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
        obj[key] = init.text;
      } else if (ts.isArrayLiteralExpression(init)) {
        const arr: string[] = [];
        for (const item of init.elements) {
          if (!ts.isStringLiteral(item) || !item.text.trim()) {
            reportInvalid(item, `${itemLabel}.${key} 只能包含非空字符串字面量`);
            return null;
          }
          arr.push(item.text);
        }
        obj[key] = arr;
      } else if (key === "where" && ts.isObjectLiteralExpression(init)) {
        const whereRec: Record<string, string> = {};
        for (const wp of init.properties) {
          if (!ts.isPropertyAssignment(wp) || ts.isComputedPropertyName(wp.name) || !ts.isStringLiteral(wp.initializer)) {
            reportInvalid(wp, `${itemLabel}.where 条目必须是静态字符串字面量正则`);
            return null;
          }
          const wk = ts.isIdentifier(wp.name) || ts.isStringLiteral(wp.name) ? wp.name.text : "";
          whereRec[wk] = wp.initializer.text;
        }
        obj[key] = whereRec;
      } else {
        reportInvalid(init, `${itemLabel}.${key} 包含不支持的动态表达式`);
        return null;
      }
    }
    try {
      validateSyntaxPatternRuleObject(obj, itemLabel, false);
    } catch (err) {
      reportInvalid(el, err instanceof Error ? err.message : String(err));
      return null;
    }
    out.push(obj as unknown as SyntaxPatternRuleConfig);
  }
  return out;
}

export function lowerFabricSyntaxPatterns(
  prefixId: string,
  rules: readonly SyntaxPatternRuleConfig[] | undefined,
  scope: {
    readonly modules?: readonly string[];
    readonly matchTags?: readonly string[];
    readonly controllers?: readonly string[];
    readonly fallbackMessage?: string;
  },
  fallbackSeverity: "error" | "warn",
): SyntaxPatternArchitectureRule[] {
  if (!rules || rules.length === 0) return [];
  return rules.map((sp, idx) => ({
    id: sp.id?.trim() ? `${prefixId}:syntax-pattern:${sp.id.trim()}` : `${prefixId}:syntax-pattern:${idx}`,
    kind: "syntax-pattern",
    ...(scope.modules ? { modules: [...scope.modules] } : {}),
    ...(scope.matchTags ? { matchTags: [...scope.matchTags] } : {}),
    ...(scope.controllers ? { controllers: [...scope.controllers] } : {}),
    pattern: sp.pattern,
    ...(sp.where ? { where: { ...sp.where } } : {}),
    ...(sp.message ?? scope.fallbackMessage ? { message: sp.message ?? scope.fallbackMessage! } : {}),
    ...(sp.suggestion ? { suggestion: sp.suggestion } : {}),
    ...(sp.replaceWith ? { replaceWith: sp.replaceWith } : {}),
    ...(sp.includeFiles ? { includeFiles: [...sp.includeFiles] } : {}),
    ...(sp.excludeFiles ? { excludeFiles: [...sp.excludeFiles] } : {}),
    severity: sp.severity ?? fallbackSeverity,
  }));
}

interface BabelNode {
  readonly type: string;
  readonly start?: number | null;
  readonly end?: number | null;
  readonly loc?: {
    readonly start: { readonly line: number; readonly column: number };
    readonly end: { readonly line: number; readonly column: number };
  } | null;
  readonly [key: string]: unknown;
}

function isBabelNode(v: unknown): v is BabelNode {
  return v !== null && typeof v === "object" && !Array.isArray(v) && typeof (v as Record<string, unknown>)["type"] === "string";
}

function parseBabelSync(source: string, isTsx = false): ParseResult | null {
  const plugins: ParserPlugin[] = isTsx
    ? ["typescript", "jsx", "decorators-legacy"]
    : ["typescript", "decorators-legacy"];
  try {
    return babelParse(source, {
      sourceType: "unambiguous",
      plugins,
      errorRecovery: true,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    });
  } catch {
    return null;
  }
}

function unwrapBabelExpr(node: BabelNode): BabelNode {
  let cur = node;
  while (cur.type === "ParenthesizedExpression" && isBabelNode(cur["expression"])) {
    cur = cur["expression"];
  }
  return cur;
}

function extractSingleBabelPatternRoot(ast: ParseResult): BabelNode | undefined {
  const prog = ast.program as unknown as BabelNode;
  const body = Array.isArray(prog["body"]) ? (prog["body"] as unknown[]) : [];
  if (body.length !== 1 || !isBabelNode(body[0])) return undefined;
  const first = body[0];
  if (first.type === "ExpressionStatement" && isBabelNode(first["expression"])) {
    return unwrapBabelExpr(first["expression"]);
  }
  return first;
}

function metaVarNameOf(ident: string): string | undefined {
  if (!ident.startsWith(META_PREFIX) || !ident.endsWith(META_SUFFIX)) return undefined;
  const inner = ident.slice(META_PREFIX.length, -META_SUFFIX.length);
  return inner.length > 0 ? inner : undefined;
}

function babelSlice(node: BabelNode, src: string): string {
  const s = typeof node.start === "number" ? node.start : 0;
  const e = typeof node.end === "number" ? node.end : 0;
  return src.slice(s, e);
}

function matchBabelAst(
  patRaw: BabelNode,
  targetRaw: BabelNode,
  targetSrc: string,
  bindings: Map<string, string>,
): boolean {
  const pat = unwrapBabelExpr(patRaw);
  const target = unwrapBabelExpr(targetRaw);

  if (pat.type === "Identifier" && typeof pat["name"] === "string") {
    const meta = metaVarNameOf(pat["name"]);
    if (meta !== undefined) {
      const captured = babelSlice(target, targetSrc);
      const prev = bindings.get(meta);
      if (prev !== undefined) return prev === captured;
      bindings.set(meta, captured);
      return true;
    }
    return target.type === "Identifier" && target["name"] === pat["name"];
  }
  if (pat.type !== target.type) return false;

  if (pat.type === "StringLiteral" || pat.type === "NumericLiteral" || pat.type === "BooleanLiteral") {
    return pat["value"] === target["value"];
  }
  if (pat.type === "NullLiteral" || pat.type === "ThisExpression") {
    return true;
  }
  if (pat.type === "BinaryExpression" || pat.type === "LogicalExpression" || pat.type === "AssignmentExpression" || pat.type === "UnaryExpression" || pat.type === "UpdateExpression") {
    if (pat["operator"] !== target["operator"] || Boolean(pat["prefix"]) !== Boolean(target["prefix"])) {
      return false;
    }
  }
  if (pat.type === "MemberExpression" || pat.type === "OptionalMemberExpression") {
    if (Boolean(pat["computed"]) !== Boolean(target["computed"])) return false;
  }

  for (const key of Object.keys(pat)) {
    if (key === "type" || BABEL_SKIP_KEYS.has(key)) continue;
    const pv = pat[key];
    const tv = target[key];
    if (isBabelNode(pv)) {
      if (!isBabelNode(tv) || !matchBabelAst(pv, tv, targetSrc, bindings)) return false;
    } else if (Array.isArray(pv)) {
      if (!Array.isArray(tv) || pv.length !== tv.length) return false;
      for (let i = 0; i < pv.length; i += 1) {
        const pi = pv[i];
        const ti = tv[i];
        if (pi === null && ti === null) continue;
        if (!isBabelNode(pi) || !isBabelNode(ti) || !matchBabelAst(pi, ti, targetSrc, bindings)) return false;
      }
    }
  }
  return true;
}

function searchSyntaxPatternFallbackSync(
  files: readonly RustBatchSourceFile[],
  pattern: string,
): SyntaxPatternMatch[] {
  const rewritten = pattern.trim().replace(META_TOKEN_RE, (_m, name: string) => `${META_PREFIX}${name}${META_SUFFIX}`);
  const patAst = parseBabelSync(rewritten, false);
  const patRoot = patAst ? extractSingleBabelPatternRoot(patAst) : undefined;
  if (!patRoot) return [];

  const matches: SyntaxPatternMatch[] = [];
  for (const item of files) {
    const ast = parseBabelSync(item.content, item.file.endsWith(".tsx"));
    if (!ast) continue;
    const visit = (value: unknown, clsName?: string, fnName?: string): void => {
      if (Array.isArray(value)) {
        for (const el of value) visit(el, clsName, fnName);
        return;
      }
      if (!isBabelNode(value)) return;
      let nextCls = clsName;
      let nextFn = fnName;
      if (value.type === "ClassDeclaration" && isBabelNode(value["id"]) && typeof value["id"]["name"] === "string") {
        nextCls = value["id"]["name"];
      } else if ((value.type === "FunctionDeclaration" || value.type === "ClassMethod") && isBabelNode(value["id"] ?? value["key"])) {
        const k = (value["id"] ?? value["key"]) as BabelNode;
        if (typeof k["name"] === "string") nextFn = k["name"];
      }
      if (value.type !== "ParenthesizedExpression") {
        const bindings = new Map<string, string>();
        if (matchBabelAst(patRoot, value, item.content, bindings)) {
          const rec: Record<string, string> = {};
          for (const [k, v] of bindings.entries()) rec[k] = v;
          matches.push({
            file: item.file,
            line: value.loc?.start.line ?? 1,
            column: (value.loc?.start.column ?? 0) + 1,
            endLine: value.loc?.end.line ?? (value.loc?.start.line ?? 1),
            matchedText: babelSlice(value, item.content),
            bindings: rec,
            ...(clsName ? { enclosingClass: clsName } : {}),
            ...(fnName ? { enclosingFunction: fnName } : {}),
          });
        }
      }
      for (const key of Object.keys(value)) {
        if (BABEL_SKIP_KEYS.has(key)) continue;
        visit(value[key], nextCls, nextFn);
      }
    };
    visit(ast.program);
  }
  return matches;
}

function interpolateTemplate(template: string, bindings: Readonly<Record<string, string>>): string {
  return template.replace(META_TOKEN_RE, (full, name: string) =>
    Object.prototype.hasOwnProperty.call(bindings, name) ? bindings[name]! : full,
  );
}

export function lintSyntaxPatternArchitectureRule(input: {
  readonly graph: ApplicationGraph;
  readonly rule: SyntaxPatternArchitectureRule;
  readonly lookupSourceContent: (filePath: string) => string | undefined;
  readonly allSourceFiles: readonly RustBatchSourceFile[];
}): Diagnostic[] {
  const { graph, rule, lookupSourceContent } = input;
  const severity = rule.severity ?? "error";
  const meta = COMPILER_DIAGNOSTIC_CODES["arch-syntax-pattern-violation"];
  const includeRxs = (rule.includeFiles ?? []).map((p) => new RegExp(p));
  const excludeRxs = (rule.excludeFiles ?? []).map((p) => new RegExp(p));
  const whereRxs = Object.entries(rule.where ?? {}).map(([k, rx]) => [k, new RegExp(rx)] as const);

  const candidateFiles = new Map<string, string>();
  const addCandidate = (rawPath: string): void => {
    const norm = rawPath.replaceAll("\\", "/");
    if (candidateFiles.has(norm)) return;
    if (includeRxs.length > 0 && !includeRxs.some((rx) => rx.test(norm))) return;
    if (excludeRxs.some((rx) => rx.test(norm))) return;
    const content = lookupSourceContent(norm);
    if (content !== undefined) candidateFiles.set(norm, content);
  };

  const hasModuleScope = Boolean(
    (rule.modules && rule.modules.length > 0)
    || (rule.matchTags && rule.matchTags.length > 0)
    || (rule.controllers && rule.controllers.length > 0),
  );

  if (hasModuleScope) {
    for (const mod of graph.modules) {
      if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
      if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) {
        continue;
      }
      if (rule.controllers && rule.controllers.length > 0) {
        for (const ctrl of mod.controllers) {
          if (rule.controllers.includes(ctrl.className)) addCandidate(ctrl.file);
        }
        continue;
      }
      addCandidate(mod.file);
      for (const p of mod.providers) addCandidate(p.file);
      for (const c of mod.controllers) addCandidate(c.file);
      for (const cmd of mod.commands) if (cmd.file) addCandidate(cmd.file);
      for (const job of mod.jobs ?? []) if (job.file) addCandidate(job.file);
      const modDir = mod.file.replaceAll("\\", "/").replace(/\/[^/]+$/, "/");
      if (modDir && modDir !== mod.file.replaceAll("\\", "/")) {
        for (const sf of input.allSourceFiles) {
          const nf = sf.file.replaceAll("\\", "/");
          if (nf.startsWith(modDir)) addCandidate(nf);
        }
      }
    }
  } else {
    for (const sf of input.allSourceFiles) {
      addCandidate(sf.file);
    }
  }

  if (candidateFiles.size === 0) return [];
  const batch: RustBatchSourceFile[] = [...candidateFiles.entries()].map(([file, content]) => ({ file, content }));
  const rawMatches = runRustSyntaxPatternBatchSync(batch, rule.pattern)
    ?? searchSyntaxPatternFallbackSync(batch, rule.pattern);

  const diagnostics: Diagnostic[] = [];
  for (const m of rawMatches) {
    const passesWhere = whereRxs.every(([varName, rx]) => {
      const boundVal = m.bindings[varName];
      return boundVal !== undefined && rx.test(boundVal);
    });
    if (!passesWhere) continue;

    const baseMsg = rule.message
      ? interpolateTemplate(rule.message, m.bindings)
      : `Syntax pattern rule "${rule.id}" matched forbidden AST pattern \`${rule.pattern}\` (${m.matchedText}).`;
    const suggestion = rule.suggestion
      ? interpolateTemplate(rule.suggestion, m.bindings)
      : rule.replaceWith
        ? `Replace with \`${interpolateTemplate(rule.replaceWith, m.bindings)}\`.`
        : `Refactor \`${m.matchedText}\` to satisfy architecture rule "${rule.id}".`;
    const replacement = rule.replaceWith ? interpolateTemplate(rule.replaceWith, m.bindings) : undefined;

    diagnostics.push({
      severity,
      code: "arch-syntax-pattern-violation",
      errorCode: meta?.code ?? "SC4256",
      ...(meta ? { docsUrl: meta.docsUrl } : {}),
      file: m.file,
      line: m.line,
      message: baseMsg,
      suggestion,
      ...(replacement !== undefined
        ? {
            fix: {
              type: "replace_syntax_pattern",
              targetFile: m.file,
              line: m.line,
              column: m.column,
              matchedText: m.matchedText,
              replacement,
            },
          }
        : {}),
    });
  }
  return diagnostics;
}

export function hasSyntaxPatternsWeakened(
  baseList: readonly SyntaxPatternRuleConfig[] | undefined,
  currList: readonly SyntaxPatternRuleConfig[] | undefined,
): boolean {
  if (!baseList || baseList.length === 0) return false;
  if (!currList || currList.length < baseList.length) return true;
  const keyOf = (r: SyntaxPatternRuleConfig): string => `${r.id ?? ""}::${r.pattern}`;
  const currByKey = new Map(currList.map((r) => [keyOf(r), r]));
  for (const b of baseList) {
    const c = currByKey.get(keyOf(b));
    if (!c) return true;
    if ((b.severity ?? "error") === "error" && c.severity === "warn") return true;
    const bWhere = b.where ?? {};
    const cWhere = c.where ?? {};
    if (Object.keys(bWhere).some((k) => cWhere[k] !== bWhere[k]) || Object.keys(cWhere).length > Object.keys(bWhere).length) {
      return true;
    }
  }
  return false;
}
