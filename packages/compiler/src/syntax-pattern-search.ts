/**
 * SeekMoon-inspired AST syntax-pattern search for TypeScript sources.
 * Matches structural AST fragments containing `$(name)` metavariables
 * regardless of whitespace, line breaks, or formatting reflows, returning
 * precise locations and bound subtree snippets for agent context scoping.
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { runRustSyntaxPatternBatchAsync } from "./rust-ast-engine";

export interface SyntaxPatternMatch {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly matchedText: string;
  readonly bindings: Readonly<Record<string, string>>;
  readonly enclosingClass?: string;
  readonly enclosingFunction?: string;
}

export interface SearchProjectSyntaxPatternOptions {
  readonly includeFiles?: readonly string[];
  readonly maxResults?: number;
}

const META_PREFIX = "__sc_meta_";
const META_SUFFIX = "__";
const META_TOKEN_RE = /\$\(([A-Za-z_][A-Za-z0-9_]*)(?::[A-Za-z_][A-Za-z0-9_]*)?\)/g;

function metavariableNameOf(text: string): string | undefined {
  if (!text.startsWith(META_PREFIX) || !text.endsWith(META_SUFFIX)) return undefined;
  const inner = text.slice(META_PREFIX.length, -META_SUFFIX.length);
  return inner.length > 0 ? inner : undefined;
}

function getLineAndColumn(sourceText: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  const clamped = Math.max(0, Math.min(offset, sourceText.length));
  for (let i = 0; i < clamped; i += 1) {
    if (sourceText.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: clamped - lastNewline };
}

function getChildren(node: ts.Node): ts.Node[] {
  const children: ts.Node[] = [];
  ts.forEachChild(node, (child) => {
    children.push(child);
  });
  return children;
}

function unwrapSinglePatternNode(sf: ts.SourceFile): ts.Node | undefined {
  const stmts = sf.statements;
  if (stmts.length !== 1) return undefined;
  const first = stmts[0]!;
  if (ts.isExpressionStatement(first)) {
    return first.expression;
  }
  return first;
}

function nodeText(node: ts.Node, sf: ts.SourceFile, sourceText: string): string {
  const start = node.getStart(sf);
  const end = node.end;
  if (start >= 0 && end >= start && end <= sourceText.length) {
    return sourceText.slice(start, end);
  }
  return node.getText(sf);
}

function matchAstNode(
  pat: ts.Node,
  target: ts.Node,
  patSf: ts.SourceFile,
  patText: string,
  targetSf: ts.SourceFile,
  targetText: string,
  bindings: Map<string, string>,
): boolean {
  if (ts.isIdentifier(pat)) {
    const metaName = metavariableNameOf(pat.text);
    if (metaName !== undefined) {
      const captured = nodeText(target, targetSf, targetText);
      const prev = bindings.get(metaName);
      if (prev !== undefined) return prev === captured;
      bindings.set(metaName, captured);
      return true;
    }
    return ts.isIdentifier(target) && pat.text === target.text;
  }

  if (ts.isStringLiteral(pat)) {
    return ts.isStringLiteral(target) && pat.text === target.text;
  }
  if (ts.isNumericLiteral(pat)) {
    return ts.isNumericLiteral(target) && pat.text === target.text;
  }
  if (ts.isNoSubstitutionTemplateLiteral(pat)) {
    return ts.isNoSubstitutionTemplateLiteral(target) && pat.text === target.text;
  }
  if (ts.isPropertyAccessExpression(pat)) {
    if (!ts.isPropertyAccessExpression(target)) return false;
    if (!matchAstNode(pat.expression, target.expression, patSf, patText, targetSf, targetText, bindings)) {
      return false;
    }
    const metaProp = metavariableNameOf(pat.name.text);
    if (metaProp !== undefined) {
      const captured = target.name.text;
      const prev = bindings.get(metaProp);
      if (prev !== undefined) return prev === captured;
      bindings.set(metaProp, captured);
      return true;
    }
    return pat.name.text === target.name.text;
  }
  if (ts.isCallExpression(pat)) {
    if (!ts.isCallExpression(target)) return false;
    if (!matchAstNode(pat.expression, target.expression, patSf, patText, targetSf, targetText, bindings)) {
      return false;
    }
    if (pat.arguments.length !== target.arguments.length) return false;
    for (let i = 0; i < pat.arguments.length; i += 1) {
      if (!matchAstNode(pat.arguments[i]!, target.arguments[i]!, patSf, patText, targetSf, targetText, bindings)) {
        return false;
      }
    }
    return true;
  }
  if (pat.kind !== target.kind) return false;

  const patChildren = getChildren(pat);
  const targetChildren = getChildren(target);
  if (patChildren.length !== targetChildren.length) {
    if (patChildren.length === 0 && targetChildren.length === 0) {
      return nodeText(pat, patSf, patText) === nodeText(target, targetSf, targetText);
    }
    return false;
  }
  if (patChildren.length === 0) {
    return nodeText(pat, patSf, patText) === nodeText(target, targetSf, targetText);
  }
  for (let i = 0; i < patChildren.length; i += 1) {
    if (!matchAstNode(patChildren[i]!, targetChildren[i]!, patSf, patText, targetSf, targetText, bindings)) {
      return false;
    }
  }
  return true;
}

function enclosingFunctionName(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
    if (node.name && ts.isIdentifier(node.name)) return node.name.text;
    return "<anonymous>";
  }
  return undefined;
}

/**
 * Searches a single TypeScript source file for AST nodes matching `pattern`,
 * where `$(name)` or `$(name:kind)` acts as a structural metavariable placeholder.
 */
export async function searchSyntaxPatternInSource(
  filePath: string,
  sourceText: string,
  pattern: string,
): Promise<readonly SyntaxPatternMatch[]> {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) return [];
  const rustMatches = await runRustSyntaxPatternBatchAsync([{ file: filePath, content: sourceText }], trimmed);
  if (rustMatches !== null) return rustMatches;
  const rewrittenPattern = trimmed.replace(META_TOKEN_RE, (_m, name: string) => `${META_PREFIX}${name}${META_SUFFIX}`);
  const patSf = await ts.createSourceFile(
    "__pattern__.ts",
    rewrittenPattern,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const patRoot = unwrapSinglePatternNode(patSf);
  if (!patRoot) return [];

  const targetSf = await ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const matches: SyntaxPatternMatch[] = [];
  const visit = (node: ts.Node, currentClass?: string, currentFn?: string): void => {
    let nextClass = currentClass;
    let nextFn = currentFn;
    if (ts.isClassDeclaration(node) && node.name) {
      nextClass = node.name.text;
    } else {
      const fnName = enclosingFunctionName(node);
      if (fnName !== undefined) nextFn = fnName;
    }

    const bindings = new Map<string, string>();
    if (matchAstNode(patRoot, node, patSf, rewrittenPattern, targetSf, sourceText, bindings)) {
      const start = node.getStart(targetSf);
      const end = node.end;
      const startPos = getLineAndColumn(sourceText, start);
      const endPos = getLineAndColumn(sourceText, end);
      const bindingObj: Record<string, string> = {};
      for (const [k, v] of bindings.entries()) bindingObj[k] = v;
      matches.push({
        file: filePath,
        line: startPos.line,
        column: startPos.column,
        endLine: endPos.line,
        matchedText: sourceText.slice(start, end),
        bindings: bindingObj,
        ...(currentClass !== undefined ? { enclosingClass: currentClass } : {}),
        ...(currentFn !== undefined ? { enclosingFunction: currentFn } : {}),
      });
    }

    ts.forEachChild(node, (child) => visit(child, nextClass, nextFn));
  };

  visit(targetSf);
  return matches;
}

async function listTypeScriptFiles(rootDir: string): Promise<string[]> {
  const result: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === "generated") {
          continue;
        }
        await visit(full);
      } else if (/\.(?:tsx?|mts|cts)$/.test(entry.name)) {
        result.push(full);
      }
    }
  };
  await visit(rootDir);
  return result.sort();
}

export async function searchProjectSyntaxPattern(
  rootDir: string,
  pattern: string,
  options: SearchProjectSyntaxPatternOptions = {},
): Promise<readonly SyntaxPatternMatch[]> {
  const trimmedPattern = pattern.trim();
  if (trimmedPattern.length === 0) return [];
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) return [];
  const maxResults = Math.max(1, options.maxResults ?? 200);
  const files = options.includeFiles
    ? options.includeFiles.map((f) => resolve(absRoot, f)).filter((f) => existsSync(f))
    : await listTypeScriptFiles(absRoot);

  const loadedFiles = await Promise.all(
    files.map(async (absFile) => ({
      file: relative(absRoot, absFile).split(sep).join("/"),
      content: await readFile(absFile, "utf8"),
    })),
  );
  const rustBatch = await runRustSyntaxPatternBatchAsync(loadedFiles, trimmedPattern);
  if (rustBatch !== null) {
    return rustBatch.slice(0, maxResults);
  }

  const matches: SyntaxPatternMatch[] = [];
  for (const item of loadedFiles) {
    if (matches.length >= maxResults) break;
    const fileMatches = await searchSyntaxPatternInSource(item.file, item.content, trimmedPattern);
    for (const m of fileMatches) {
      matches.push(m);
      if (matches.length >= maxResults) break;
    }
  }
  return matches;
}
