import { basename, posix } from "node:path";
import { parse as babelParse, type ParseResult, type ParserPlugin } from "@babel/parser";
import { scanLegacyAotPackageAndCjsViolations, scanMonomorphicShapeViolations } from "./aot-compat-registry";
import { BUILTIN_ASPECT_INTRINSIC_META } from "./aspect-metadata-ast";
import { checkClientEnvConsistency } from "./client-web-governance";
import { lintCodeMetricsThresholds, type ApplicationCodeMetricsReport } from "./code-metrics";
import type { DataCatalogDocument } from "./data-catalog";
import { collectModuleConsumers, type ModuleFabricAccessEdge } from "./di-resolution";
import { featureTransitionForRoute } from "./feature";
import { routeSchemaGraphKey } from "./route-schema-aot";
import { getRustArchSourceSummarySync, primeRustAstBatchSync, type RustArchClassHandlerRoute, type RustBatchRequestedOps } from "./rust-ast-engine";
import { lintSyntaxPatternArchitectureRule, type SyntaxPatternArchitectureRule } from "./syntax-pattern-governance";
import type { ApplicationGraph, AspectRefNode, AspectSemanticRole, CodeMetricsThresholdsConfig, Diagnostic, GovernanceProfileName, NamingConventionsConfig } from "./types";
import { joinRoutePaths } from "./util";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

interface ArchBabelNode {
  readonly type: string;
  readonly start?: number | null;
  readonly end?: number | null;
  readonly loc?: { readonly start: { readonly line: number; readonly column: number } } | null;
  readonly [key: string]: unknown;
}

interface ParsedArchImportRef {
  readonly specifier: string;
  readonly line: number;
  readonly kind: "import" | "export" | "dynamic-import" | "require";
  readonly typeOnly: boolean;
}

interface ParsedArchTextChunk {
  readonly text: string;
  readonly line: number;
}

interface ParsedArchSourceSummary {
  readonly ast: ParseResult | null;
  readonly imports: readonly ParsedArchImportRef[];
  readonly stringChunks: readonly ParsedArchTextChunk[];
  readonly nonExemptServiceRoleLines: readonly number[];
  readonly identifiers: ReadonlyArray<{ readonly name: string; readonly line: number }>;
  readonly dbModelWrites: ReadonlyArray<{ readonly model: string; readonly line: number }>;
  readonly envReads: ReadonlyArray<{ readonly name: string; readonly line: number }>;
  readonly exportedModuleClassName?: string;
  readonly processImmediatelyTrueLine?: number;
  readonly classHandlers?: readonly RustArchClassHandlerRoute[];
  readonly fallbackDecoratorLines?: Readonly<Record<string, number>>;
}

const ARCH_AST_SKIP_KEYS = new Set(["loc", "start", "end", "extra", "comments", "leadingComments", "trailingComments", "innerComments"]);
const DB_MUTATION_METHODS = new Set(["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"]);
const ARCH_WRAPPER_TYPES = new Set(["ParenthesizedExpression", "TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion", "TSNonNullExpression", "TSInstantiationExpression"]);

function isPlainArchObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isArchAstNode(value: unknown): value is ArchBabelNode {
  return isPlainArchObject(value) && typeof value["type"] === "string";
}
function nodeLine(node: ArchBabelNode, offset = 0): number {
  return Math.max(1, (node.loc?.start.line ?? 1) + offset);
}
function unwrapArchExpr(node: ArchBabelNode): ArchBabelNode {
  let cur = node;
  while (ARCH_WRAPPER_TYPES.has(cur.type) && isArchAstNode(cur["expression"])) cur = cur["expression"];
  return cur;
}

function readArchStaticString(raw: unknown): string | null {
  if (!isArchAstNode(raw)) return null;
  const node = unwrapArchExpr(raw);
  if (node.type === "StringLiteral" && typeof node["value"] === "string") {
    return node["value"];
  }
  if (
    node.type === "TemplateLiteral"
    && Array.isArray(node["expressions"])
    && node["expressions"].length === 0
    && Array.isArray(node["quasis"])
    && node["quasis"].length === 1
  ) {
    const quasi = node["quasis"][0];
    if (isArchAstNode(quasi) && isPlainArchObject(quasi["value"])) {
      const cooked = quasi["value"]["cooked"];
      const rawText = quasi["value"]["raw"];
      return typeof cooked === "string" ? cooked : typeof rawText === "string" ? rawText : null;
    }
  }
  return null;
}

function readArchMemberProp(member: ArchBabelNode): string | null {
  const computed = member["computed"] === true;
  const prop = member["property"];
  if (!computed && isArchAstNode(prop) && prop.type === "Identifier" && typeof prop["name"] === "string") {
    return prop["name"];
  }
  if (computed) {
    return readArchStaticString(prop);
  }
  return null;
}

function extractSfcScriptPreservingLines(file: string, content: string): string {
  if (!/\.(?:svelte|vue)$/iu.test(file)) {
    return content;
  }
  const chars: string[] = new Array<string>(content.length);
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    chars[i] = ch === "\n" || ch === "\r" ? ch : " ";
  }
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/giu;
  let match: RegExpExecArray | null;
  while ((match = scriptRegex.exec(content)) !== null) {
    const full = match[0];
    const body = match[1] ?? "";
    const openGt = full.indexOf(">");
    if (openGt === -1) continue;
    const bodyStart = match.index + openGt + 1;
    for (let i = 0; i < body.length; i += 1) {
      chars[bodyStart + i] = content[bodyStart + i]!;
    }
    const closeIdx = bodyStart + body.length;
    if (closeIdx < chars.length && chars[closeIdx] === " ") {
      chars[closeIdx] = ";";
    }
  }
  return chars.join("");
}

function parseBabelWithRecovery(code: string, file: string): ParseResult | null {
  if (code.trim() === "") return null;
  const cleanFile = file.toLowerCase();
  const preferJsx = cleanFile.endsWith(".tsx") || cleanFile.endsWith(".jsx");
  const pluginSets: readonly (readonly ParserPlugin[])[] = preferJsx
    ? [
        ["typescript", "jsx", "decorators-legacy"],
        ["typescript", "decorators-legacy"],
        ["typescript", "jsx", "decorators", "decoratorAutoAccessors"],
        ["typescript", "decorators", "decoratorAutoAccessors"],
      ]
    : [
        ["typescript", "decorators-legacy"],
        ["typescript", "jsx", "decorators-legacy"],
        ["typescript", "decorators", "decoratorAutoAccessors"],
        ["typescript", "jsx", "decorators", "decoratorAutoAccessors"],
      ];

  let firstRecovered: ParseResult | null = null;
  for (const plugins of pluginSets) {
    try {
      const ast = babelParse(code, {
        sourceType: "unambiguous",
        plugins: [...plugins],
        errorRecovery: true,
        createParenthesizedExpressions: true,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        allowSuperOutsideMethod: true,
        allowNewTargetOutsideFunction: true,
        allowImportExportEverywhere: true,
        allowUndeclaredExports: true,
        allowYieldOutsideFunction: true,
      });
      if (ast.errors.length === 0) return ast;
      if (!firstRecovered) firstRecovered = ast;
    } catch {
      // Try next plugin combination.
    }
  }
  return firstRecovered;
}

function isClaimsRoleMember(raw: unknown): boolean {
  if (!isArchAstNode(raw)) return false;
  const node = unwrapArchExpr(raw);
  if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return false;
  if (readArchMemberProp(node) !== "role") return false;
  if (!isArchAstNode(node["object"])) return false;
  const obj = unwrapArchExpr(node["object"]);
  if (obj.type === "Identifier" && obj["name"] === "claims") return true;
  if (obj.type === "MemberExpression" || obj.type === "OptionalMemberExpression") {
    return readArchMemberProp(obj) === "claims";
  }
  return false;
}

function isEnvHostObject(raw: unknown, hostName: "process" | "Bun" | "Deno"): boolean {
  if (!isArchAstNode(raw)) return false;
  const node = unwrapArchExpr(raw);
  if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return false;
  if (readArchMemberProp(node) !== "env") return false;
  if (!isArchAstNode(node["object"])) return false;
  const host = unwrapArchExpr(node["object"]);
  if (host.type === "Identifier" && host["name"] === hostName) return true;
  if (host.type === "MemberExpression" || host.type === "OptionalMemberExpression") {
    return (
      readArchMemberProp(host) === hostName
      && isArchAstNode(host["object"])
      && unwrapArchExpr(host["object"]).type === "Identifier"
      && unwrapArchExpr(host["object"])["name"] === "globalThis"
    );
  }
  return false;
}

function analyzeArchSourceFile(file: string, rawContent: string): ParsedArchSourceSummary {
  const rustSummary = getRustArchSourceSummarySync(file, rawContent);
  if (rustSummary !== null) {
    if (rustSummary.parsedOk) return { ast: null, ...rustSummary };
    return { ast: null, imports: [], stringChunks: [], nonExemptServiceRoleLines: [], identifiers: [], dbModelWrites: [], envReads: [] };
  }
  const prepared = extractSfcScriptPreservingLines(file, rawContent);
  const ast = parseBabelWithRecovery(prepared, file);
  if (!ast || !isArchAstNode(ast.program)) {
    return { ast: null, imports: [], stringChunks: [], nonExemptServiceRoleLines: [], identifiers: [], dbModelWrites: [], envReads: [] };
  }

  const imports: ParsedArchImportRef[] = [];
  const stringChunks: ParsedArchTextChunk[] = [];
  const exemptServiceRoleNodes = new Set<ArchBabelNode>();
  const nonExemptServiceRoleLines: number[] = [];
  const identifiers: Array<{ readonly name: string; readonly line: number }> = [];
  const dbModelWrites: Array<{ readonly model: string; readonly line: number }> = [];
  const envReads: Array<{ readonly name: string; readonly line: number }> = [];
  let exportedModuleClassName: string | undefined;
  let processImmediatelyTrueLine: number | undefined;

  const body = Array.isArray(ast.program["body"]) ? ast.program["body"] : [];
  for (const stmt of body) {
    if (!isArchAstNode(stmt) || stmt.type !== "ExportNamedDeclaration") continue;
    const decl = isArchAstNode(stmt["declaration"]) ? stmt["declaration"] : null;
    if (!decl || decl.type !== "ClassDeclaration") continue;
    const clsId = isArchAstNode(decl["id"]) && decl["id"].type === "Identifier" ? decl["id"] : null;
    if (!clsId || typeof clsId["name"] !== "string") continue;
    const decorators = [
      ...(Array.isArray(stmt["decorators"]) ? stmt["decorators"] : []),
      ...(Array.isArray(decl["decorators"]) ? decl["decorators"] : []),
    ];
    const hasModuleDec = decorators.some((dec) => {
      if (!isArchAstNode(dec) || !isArchAstNode(dec["expression"])) return false;
      const expr = unwrapArchExpr(dec["expression"]);
      if (expr.type !== "CallExpression" || !isArchAstNode(expr["callee"])) return false;
      const callee = unwrapArchExpr(expr["callee"]);
      return callee.type === "Identifier" && callee["name"] === "Module";
    });
    if (hasModuleDec) {
      exportedModuleClassName = clsId["name"];
      break;
    }
  }

  const markExemptServiceRoleComparisons = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) markExemptServiceRoleComparisons(item);
      return;
    }
    if (!isArchAstNode(value)) return;
    if (
      value.type === "BinaryExpression"
      && (value["operator"] === "===" || value["operator"] === "!==" || value["operator"] === "==" || value["operator"] === "!=")
    ) {
      const left = isArchAstNode(value["left"]) ? unwrapArchExpr(value["left"]) : null;
      const right = isArchAstNode(value["right"]) ? unwrapArchExpr(value["right"]) : null;
      if (left && right) {
        if (isClaimsRoleMember(left) && readArchStaticString(right) === "service_role") {
          exemptServiceRoleNodes.add(right);
          if (right.type === "TemplateLiteral" && Array.isArray(right["quasis"]) && isArchAstNode(right["quasis"][0])) {
            exemptServiceRoleNodes.add(right["quasis"][0]);
          }
        } else if (isClaimsRoleMember(right) && readArchStaticString(left) === "service_role") {
          exemptServiceRoleNodes.add(left);
          if (left.type === "TemplateLiteral" && Array.isArray(left["quasis"]) && isArchAstNode(left["quasis"][0])) {
            exemptServiceRoleNodes.add(left["quasis"][0]);
          }
        }
      }
    }
    for (const key of Object.keys(value)) {
      if (ARCH_AST_SKIP_KEYS.has(key)) continue;
      markExemptServiceRoleComparisons(value[key]);
    }
  };
  markExemptServiceRoleComparisons(ast.program);

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isArchAstNode(value)) return;

    const line = nodeLine(value);

    if (value.type === "Identifier" && typeof value["name"] === "string") {
      identifiers.push({ name: value["name"], line });
      if (value["name"] === "service_role") {
        nonExemptServiceRoleLines.push(line);
      }
      return;
    }

    if (value.type === "StringLiteral" && typeof value["value"] === "string") {
      stringChunks.push({ text: value["value"], line });
      if (!exemptServiceRoleNodes.has(value) && /\bservice_role\b/u.test(value["value"])) {
        nonExemptServiceRoleLines.push(line);
      }
      return;
    }

    if (value.type === "TemplateLiteral") {
      const quasis = Array.isArray(value["quasis"]) ? value["quasis"] : [];
      const parts: string[] = [];
      for (const q of quasis) {
        if (!isArchAstNode(q) || !isPlainArchObject(q["value"])) continue;
        const text = typeof q["value"]["cooked"] === "string"
          ? q["value"]["cooked"]
          : typeof q["value"]["raw"] === "string"
            ? q["value"]["raw"]
            : "";
        parts.push(text);
        const qLine = nodeLine(q);
        stringChunks.push({ text, line: qLine });
        if (!exemptServiceRoleNodes.has(value) && !exemptServiceRoleNodes.has(q) && /\bservice_role\b/u.test(text)) {
          nonExemptServiceRoleLines.push(qLine);
        }
      }
      if (parts.length > 1) {
        stringChunks.push({ text: parts.join(" __expr__ "), line });
      }
      visit(value["expressions"]);
      return;
    }

    if (value.type === "ImportDeclaration") {
      if (isArchAstNode(value["source"]) && typeof value["source"]["value"] === "string") {
        const specs = Array.isArray(value["specifiers"]) ? value["specifiers"] : [];
        const typeOnly =
          value["importKind"] === "type"
          || (specs.length > 0
            && specs.every((s) => isArchAstNode(s) && s.type === "ImportSpecifier" && s["importKind"] === "type"));
        imports.push({
          specifier: value["source"]["value"],
          line,
          kind: "import",
          typeOnly,
        });
      }
      visit(value["specifiers"]);
      return;
    }

    if (value.type === "ExportNamedDeclaration") {
      if (isArchAstNode(value["source"]) && typeof value["source"]["value"] === "string") {
        const specs = Array.isArray(value["specifiers"]) ? value["specifiers"] : [];
        const typeOnly =
          value["exportKind"] === "type"
          || (specs.length > 0
            && specs.every((s) => isArchAstNode(s) && s.type === "ExportSpecifier" && s["exportKind"] === "type"));
        imports.push({
          specifier: value["source"]["value"],
          line,
          kind: "export",
          typeOnly,
        });
      }
      visit(value["declaration"]);
      visit(value["specifiers"]);
      return;
    }

    if (value.type === "ExportAllDeclaration") {
      if (isArchAstNode(value["source"]) && typeof value["source"]["value"] === "string") {
        imports.push({
          specifier: value["source"]["value"],
          line,
          kind: "export",
          typeOnly: value["exportKind"] === "type",
        });
      }
      return;
    }

    if (value.type === "TSImportEqualsDeclaration") {
      if (
        isArchAstNode(value["moduleReference"])
        && value["moduleReference"].type === "TSExternalModuleReference"
      ) {
        const spec = readArchStaticString(value["moduleReference"]["expression"]);
        if (spec !== null) {
          imports.push({
            specifier: spec,
            line,
            kind: "require",
            typeOnly: value["isTypeOnly"] === true,
          });
        }
      }
      return;
    }

    if (value.type === "ImportExpression") {
      const spec = readArchStaticString(value["source"]);
      if (spec !== null) {
        imports.push({
          specifier: spec,
          line,
          kind: "dynamic-import",
          typeOnly: false,
        });
      }
    }

    if (value.type === "ObjectProperty") {
      const keyNode = isArchAstNode(value["key"]) ? unwrapArchExpr(value["key"]) : null;
      const keyName = value["computed"] !== true && keyNode?.type === "Identifier" && typeof keyNode["name"] === "string"
        ? keyNode["name"]
        : readArchStaticString(keyNode);
      const valNode = isArchAstNode(value["value"]) ? unwrapArchExpr(value["value"]) : null;
      if (
        processImmediatelyTrueLine === undefined
        && keyName === "process_immediately"
        && valNode?.type === "BooleanLiteral"
        && valNode["value"] === true
      ) {
        processImmediatelyTrueLine = line;
      }
    }

    if (value.type === "MemberExpression" || value.type === "OptionalMemberExpression") {
      const propName = readArchMemberProp(value);
      if (
        propName !== null
        && /^[A-Z0-9_]+$/u.test(propName)
        && (isEnvHostObject(value["object"], "process") || isEnvHostObject(value["object"], "Bun"))
      ) {
        envReads.push({ name: propName, line });
      }
    }

    if (value.type === "CallExpression" || value.type === "OptionalCallExpression") {
      const callee = isArchAstNode(value["callee"]) ? unwrapArchExpr(value["callee"]) : null;
      const args = Array.isArray(value["arguments"]) ? value["arguments"] : [];
      if (callee) {
        if (callee.type === "Import" && args.length > 0) {
          const spec = readArchStaticString(args[0]);
          if (spec !== null) {
            imports.push({ specifier: spec, line, kind: "dynamic-import", typeOnly: false });
          }
        } else if (
          ((callee.type === "Identifier" && callee["name"] === "require")
            || ((callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression")
              && readArchMemberProp(callee) === "require"
              && isArchAstNode(callee["object"])
              && unwrapArchExpr(callee["object"]).type === "MetaProperty"))
          && args.length > 0
        ) {
          const spec = readArchStaticString(args[0]);
          if (spec !== null) {
            imports.push({ specifier: spec, line, kind: "require", typeOnly: false });
          }
        } else if (
          (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression")
          && readArchMemberProp(callee) === "get"
          && isEnvHostObject(callee["object"], "Deno")
          && args.length > 0
        ) {
          const envKey = readArchStaticString(args[0]);
          if (envKey !== null && /^[A-Z0-9_]+$/u.test(envKey)) {
            envReads.push({ name: envKey, line });
          }
        } else if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
          const methodProp = readArchMemberProp(callee);
          if (methodProp !== null && DB_MUTATION_METHODS.has(methodProp) && isArchAstNode(callee["object"])) {
            const modelMember = unwrapArchExpr(callee["object"]);
            if (modelMember.type === "MemberExpression" || modelMember.type === "OptionalMemberExpression") {
              const modelName = readArchMemberProp(modelMember);
              const hostObj = isArchAstNode(modelMember["object"]) ? unwrapArchExpr(modelMember["object"]) : null;
              const isDbOrTxHost =
                (hostObj?.type === "Identifier" && (hostObj["name"] === "tx" || hostObj["name"] === "db"))
                || ((hostObj?.type === "MemberExpression" || hostObj?.type === "OptionalMemberExpression")
                  && (readArchMemberProp(hostObj) === "db" || readArchMemberProp(hostObj) === "tx"));
              if (modelName !== null && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(modelName) && isDbOrTxHost) {
                dbModelWrites.push({ model: modelName, line });
              }
            }
          }
        }
      }
    }

    for (const key of Object.keys(value)) {
      if (ARCH_AST_SKIP_KEYS.has(key)) continue;
      visit(value[key]);
    }
  };

  visit(ast.program);

  return {
    ast,
    imports,
    stringChunks,
    nonExemptServiceRoleLines,
    identifiers,
    dbModelWrites,
    envReads,
    ...(exportedModuleClassName !== undefined ? { exportedModuleClassName } : {}),
    ...(processImmediatelyTrueLine !== undefined ? { processImmediatelyTrueLine } : {}),
  };
}

function findControllerRouteDecoratorLine(
  summary: ParsedArchSourceSummary,
  rawContent: string,
  file: string,
  className: string,
  handlerName: string,
  methodUpper: string,
): number {
  const expectedDecName = `${methodUpper[0] ?? ""}${methodUpper.slice(1).toLowerCase()}`;
  if (summary.ast === null && (summary.classHandlers !== undefined || summary.fallbackDecoratorLines !== undefined)) {
    const handlers = summary.classHandlers ?? [];
    const exact = handlers.find((h) => h.className === className && h.handlerName === handlerName) ?? handlers.find((h) => h.handlerName === handlerName);
    if (exact) return exact.decoratorLines[expectedDecName] ?? exact.memberLine;
    if (summary.fallbackDecoratorLines?.[expectedDecName] !== undefined) return summary.fallbackDecoratorLines[expectedDecName];
  }

  const searchProgram = (program: ArchBabelNode, lineOffset: number): number | null => {
    let fallbackDecoratorLine: number | null = null;
    let foundHandlerLine: number | null = null;

    const inspectClassMembers = (members: readonly unknown[]): void => {
      for (const member of members) {
        if (!isArchAstNode(member)) continue;
        if (member.type !== "ClassMethod" && member.type !== "ClassProperty" && member.type !== "ClassPrivateMethod") {
          continue;
        }
        const keyNode = isArchAstNode(member["key"]) ? unwrapArchExpr(member["key"]) : null;
        const memberName =
          member["computed"] !== true && keyNode?.type === "Identifier" && typeof keyNode["name"] === "string"
            ? keyNode["name"]
            : readArchStaticString(keyNode);
        const decorators = Array.isArray(member["decorators"]) ? member["decorators"] : [];
        let matchingDecLine: number | null = null;
        for (const dec of decorators) {
          if (!isArchAstNode(dec) || !isArchAstNode(dec["expression"])) continue;
          const expr = unwrapArchExpr(dec["expression"]);
          const callee = expr.type === "CallExpression" && isArchAstNode(expr["callee"])
            ? unwrapArchExpr(expr["callee"])
            : expr;
          if (callee.type === "Identifier" && callee["name"] === expectedDecName) {
            const dLine = nodeLine(dec, lineOffset);
            if (matchingDecLine === null) matchingDecLine = dLine;
            if (fallbackDecoratorLine === null) fallbackDecoratorLine = dLine;
          }
        }
        if (memberName === handlerName && foundHandlerLine === null) {
          foundHandlerLine = matchingDecLine ?? nodeLine(member, lineOffset);
        }
      }
    };

    const walkClasses = (value: unknown, preferExactClass: boolean): void => {
      if (foundHandlerLine !== null) return;
      if (Array.isArray(value)) {
        for (const item of value) walkClasses(item, preferExactClass);
        return;
      }
      if (!isArchAstNode(value)) return;
      if (value.type === "ClassDeclaration" || value.type === "ClassExpression") {
        const clsId = isArchAstNode(value["id"]) && value["id"].type === "Identifier" ? String(value["id"]["name"]) : "";
        if (!preferExactClass || clsId === className) {
          const bodyObj = isArchAstNode(value["body"]) ? value["body"] : null;
          const bodyMembers = bodyObj && Array.isArray(bodyObj["body"]) ? bodyObj["body"] : [];
          inspectClassMembers(bodyMembers);
        }
      }
      for (const key of Object.keys(value)) {
        if (ARCH_AST_SKIP_KEYS.has(key)) continue;
        walkClasses(value[key], preferExactClass);
      }
    };

    walkClasses(program, true);
    if (foundHandlerLine !== null) return foundHandlerLine;
    walkClasses(program, false);
    if (foundHandlerLine !== null) return foundHandlerLine;
    return fallbackDecoratorLine;
  };

  if (summary.ast && isArchAstNode(summary.ast.program)) {
    const direct = searchProgram(summary.ast.program, 0);
    if (direct !== null) return direct;
  }

  // Fallback for synthetic classless controller snippets in unit tests (`@Post(...) handler() {}`)
  const wrappedAst = parseBabelWithRecovery(`class ${className || "__Controller"} {\n${rawContent}\n}`, file);
  if (wrappedAst && isArchAstNode(wrappedAst.program)) {
    const wrapped = searchProgram(wrappedAst.program, -1);
    if (wrapped !== null) return wrapped;
  }

  return 1;
}

export interface ArchitectureLayerSpec {
  readonly name: string;
  readonly modules?: readonly string[];
  readonly matchTags?: readonly string[];
  readonly mayDependOnLayers?: readonly string[];
}

export type NamingConventionTarget = "module" | "controller" | "command" | "job" | "query" | "provider" | "permission";

export type ArchitectureRule =
  | {
      readonly id: string;
      readonly kind: "forbid-import";
      readonly fromModules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly forbidPattern: string;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "require-command-governance";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly requirePermission?: boolean;
      readonly requireAudit?: boolean;
      readonly requireIdempotency?: boolean;
      readonly requireAspects?: readonly string[];
      readonly severity?: "error" | "warn";
    }
  | {
      readonly id: string;
      readonly kind: "forbid-controller-write-sql";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly controllers?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-shared-business-io";
      readonly sharedPaths?: readonly string[];
      readonly forbidPatterns?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-unowned-src-files";
      readonly allowPaths?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-client-write-bypass";
      readonly clientPaths?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-cross-feature-table-write";
      readonly tableOwnership?: Readonly<Record<string, string>>;
      readonly allowModules?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-cross-feature-deep-import";
      readonly allowModules?: readonly string[];
      readonly allowPublicFiles?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-unguarded-mutation-route";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly controllers?: readonly string[];
      readonly allowModules?: readonly string[];
      readonly allowPaths?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "module-dependency";
      readonly fromModules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly onlyDependOnModules?: readonly string[];
      readonly forbidDependOnModules?: readonly string[];
      readonly onlyDependOnModulesWithTags?: readonly string[];
      readonly forbidDependOnModulesWithTags?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "can-only-be-used-from";
      readonly targetModules?: readonly string[];
      readonly targetTokens?: readonly string[];
      readonly targetImportPattern?: string;
      readonly allowedModules?: readonly string[];
      readonly allowedTags?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "cannot-be-used-from";
      readonly targetModules?: readonly string[];
      readonly targetTokens?: readonly string[];
      readonly targetImportPattern?: string;
      readonly forbiddenModules?: readonly string[];
      readonly forbiddenTags?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "require-operation-aspects";
      readonly targets?: readonly ("route" | "command" | "job")[];
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly controllers?: readonly string[];
      readonly methods?: readonly ("GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS")[];
      readonly requireAspects?: readonly string[];
      readonly requireRoles?: readonly AspectSemanticRole[];
      readonly skipPublicRoutes?: boolean;
      readonly exemptCommandBoundRoutes?: boolean;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "experimental-api";
      readonly experimentalModules?: readonly string[];
      readonly experimentalTokens?: readonly string[];
      readonly experimentalImportPattern?: string;
      readonly allowModules?: readonly string[];
      readonly allowTags?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "naming-convention";
      readonly target: NamingConventionTarget;
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly pattern?: string;
      readonly prefix?: string;
      readonly suffix?: string;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "require-naming-convention";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly namingConventions: NamingConventionsConfig;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-sync-heavy-media";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly controllers?: readonly string[];
      readonly maxInlineBase64Bytes?: number;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "require-queue-governance";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly requireIdempotency?: boolean;
      readonly requireTimeout?: boolean;
      readonly requireRoles?: readonly AspectSemanticRole[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "code-metrics";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly controllers?: readonly string[];
      readonly thresholds: CodeMetricsThresholdsConfig;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "layer-architecture";
      readonly layers: readonly ArchitectureLayerSpec[];
      readonly allowSameLayer?: boolean;
      readonly requireAllModulesLayered?: boolean;
      readonly excludeModules?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "implement-contract";
      readonly target: "controller" | "command" | "job" | "provider";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly controllers?: readonly string[];
      readonly classNamePattern?: string;
      readonly requireImplements?: readonly string[];
      readonly requireExtends?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-legacy-aot-packages";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly controllers?: readonly string[];
      readonly allowModules?: readonly string[];
      readonly allowPackages?: readonly string[];
      readonly extraPackages?: Readonly<Record<string, string>>;
      readonly forbidCjsSyntax?: boolean;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "require-monomorphic-aot-shapes";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly controllers?: readonly string[];
      readonly checkDeleteOperator?: boolean;
      readonly checkReturnFieldOrder?: boolean;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | SyntaxPatternArchitectureRule;

export interface EnvVarRule {
  readonly required?: boolean;
  readonly secret?: boolean;
  readonly client?: boolean;
  readonly pattern?: string;
  readonly enum?: readonly string[];
  readonly description?: string;
}

export type EnvSchemaConfig = Record<string, EnvVarRule>;

export interface SourceTextFile {
  readonly file: string;
  readonly content: string;
}

/**
 * Metalama-inspired compile-time architecture rules enforcing layer isolation,
 * mandatory Command governance, and controller/SQL write boundaries.
 */
export function lintArchitectureRules(input: {
  readonly graph: ApplicationGraph;
  readonly rules: readonly ArchitectureRule[];
  readonly sourceFiles?: readonly SourceTextFile[];
  readonly catalog?: DataCatalogDocument;
  readonly codeMetricsReport?: ApplicationCodeMetricsReport;
}): Diagnostic[] {
  if (input.sourceFiles && input.sourceFiles.length > 0) {
    const legacyRules = input.rules.filter((r): r is Extract<ArchitectureRule, { readonly kind: "forbid-legacy-aot-packages" }> => r.kind === "forbid-legacy-aot-packages");
    const shapeRules = input.rules.filter((r): r is Extract<ArchitectureRule, { readonly kind: "require-monomorphic-aot-shapes" }> => r.kind === "require-monomorphic-aot-shapes");
    const batchOps: RustBatchRequestedOps = {
      archSummary: true,
      ...(legacyRules.length === 1 && legacyRules[0] ? { legacyAot: { allowPackages: legacyRules[0].allowPackages ?? [], ...(legacyRules[0].extraPackages ? { extraPackages: legacyRules[0].extraPackages } : {}), forbidCjsSyntax: legacyRules[0].forbidCjsSyntax !== false } } : {}),
      ...(shapeRules.length === 1 && shapeRules[0] ? { monomorphicShapes: { checkDeleteOperator: shapeRules[0].checkDeleteOperator !== false, checkReturnFieldOrder: shapeRules[0].checkReturnFieldOrder !== false } } : {}),
    };
    primeRustAstBatchSync(input.sourceFiles, batchOps);
  }
  const diagnostics: Diagnostic[] = [];
  const sourceByFile = new Map<string, string>();
  for (const item of input.sourceFiles ?? []) {
    sourceByFile.set(item.file.replaceAll("\\", "/"), item.content);
  }
  const summaryCache = new Map<string, ParsedArchSourceSummary>();
  const getSummary = (file: string, content: string): ParsedArchSourceSummary => {
    const cacheKey = `${file.replaceAll("\\", "/")}::${content.length}`;
    let cached = summaryCache.get(cacheKey);
    if (!cached) {
      cached = analyzeArchSourceFile(file, content);
      summaryCache.set(cacheKey, cached);
    }
    return cached;
  };
  const lookupSourceContent = (filePath: string): string | undefined => {
    const normalizedFile = filePath.replaceAll("\\", "/");
    return (
      sourceByFile.get(normalizedFile)
      ?? sourceByFile.get(normalizedFile.replace(/^\.\//, ""))
      ?? [...sourceByFile.entries()].find(([k]) => k.endsWith(`/${normalizedFile}`) || normalizedFile.endsWith(`/${k}`))?.[1]
    );
  };

  for (const rule of input.rules) {
    const severity = rule.severity ?? "error";

    if (rule.kind === "forbid-import") {
      const targetRegex = new RegExp(rule.forbidPattern);
      for (const mod of input.graph.modules) {
        if (rule.fromModules && rule.fromModules.length > 0 && !rule.fromModules.includes(mod.name)) {
          continue;
        }
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) {
          continue;
        }
        const candidateFiles = new Set<string>([
          mod.file.replaceAll("\\", "/"),
          ...mod.providers.map((p) => p.file.replaceAll("\\", "/")),
          ...mod.controllers.map((c) => c.file.replaceAll("\\", "/")),
        ]);
        const modDir = mod.file.replaceAll("\\", "/").replace(/\/[^/]+$/, "/");
        if (modDir && modDir !== mod.file.replaceAll("\\", "/")) {
          for (const key of sourceByFile.keys()) {
            if (key.startsWith(modDir) || key.includes(`/${modDir}`)) {
              candidateFiles.add(key);
            }
          }
        }
        for (const file of candidateFiles) {
          const content = lookupSourceContent(file);
          if (!content) continue;
          const summary = getSummary(file, content);
          for (const imp of summary.imports) {
            if (!targetRegex.test(imp.specifier)) continue;
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4201",
              file,
              line: imp.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}" forbids module "${mod.name}" from importing "${imp.specifier}".`,
              suggestion: `Remove or invert dependency on "${imp.specifier}" via an exported application port.`,
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "require-command-governance") {
      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;
        for (const cmd of mod.commands) {
          if (rule.requirePermission && !cmd.permission) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4202",
              file: mod.file,
              line: mod.line,
              message: `Architecture rule "${rule.id}": Command "${cmd.name}" in "${mod.name}" must declare an explicit permission.`,
            });
          }
          if (rule.requireAudit && !cmd.audit) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4202",
              file: mod.file,
              line: mod.line,
              message: `Architecture rule "${rule.id}": Command "${cmd.name}" in "${mod.name}" must declare an audit event.`,
            });
          }
          if (rule.requireIdempotency && cmd.idempotency !== "required") {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4202",
              file: mod.file,
              line: mod.line,
              message: `Architecture rule "${rule.id}": Command "${cmd.name}" in "${mod.name}" must require idempotency.`,
            });
          }
          if (rule.requireAspects && rule.requireAspects.length > 0) {
            const boundNames = new Set([
              ...(mod.aspects ?? []).map((a) => a.name),
              ...(cmd.aspects ?? []).map((a) => a.name),
            ]);
            for (const requiredAspect of rule.requireAspects) {
              if (!boundNames.has(requiredAspect)) {
                diagnostics.push({
                  severity,
                  code: `arch-rule-${rule.id}`,
                  errorCode: "SC4202",
                  file: mod.file,
                  line: mod.line,
                  message: `Architecture rule "${rule.id}": Command "${cmd.name}" must bind static aspect "${requiredAspect}".`,
                });
              }
            }
          }
        }
      }
      continue;
    }

    if (rule.kind === "forbid-controller-write-sql") {
      const writeSqlRegex = /\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE\s+TABLE)\b/i;
      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;
        for (const ctrl of mod.controllers) {
          if (rule.controllers && rule.controllers.length > 0 && !rule.controllers.includes(ctrl.className)) continue;
          const content = lookupSourceContent(ctrl.file);
          if (!content) continue;
          const summary = getSummary(ctrl.file, content);
          const hitChunk = summary.stringChunks.find((chunk) => writeSqlRegex.test(chunk.text));
          if (!hitChunk) continue;
          diagnostics.push({
            severity,
            code: `arch-rule-${rule.id}`,
            errorCode: "SC4203",
            file: ctrl.file,
            line: hitChunk.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": Controller "${ctrl.className}" contains direct mutating SQL; route writes through a Durable @Command.`,
          });
        }
      }
      continue;
    }

    if (rule.kind === "forbid-shared-business-io") {
      const sharedPrefixes = (rule.sharedPaths ?? ["shared/", "common/", "lib/", "utils/"])
        .map((entry) => entry.replaceAll("\\", "/").replace(/^\.\//, ""));
      const forbiddenTokens = rule.forbidPatterns ?? [
        "@supacloud/db",
        "@supacloud/db-zenstack",
        "@supacloud/commands",
        "generated/tx",
        "createZenStackDatabase",
        "createBunSqlHost",
        "createTypeBoxTransactionalCommand",
        "ModelCommand",
        "DecoratedModelCommand",
      ];
      for (const source of input.sourceFiles ?? []) {
        const normalized = source.file.replaceAll("\\", "/").replace(/^\.\//, "");
        if (/(?:^|\/)(?:web|client|browser|frontend)\//.test(normalized)) {
          continue;
        }
        if (!sharedPrefixes.some((prefix) => normalized.startsWith(prefix) || normalized.includes(`/${prefix}`))) {
          continue;
        }
        const summary = getSummary(source.file, source.content);
        let reported = false;
        for (const imp of summary.imports) {
          const specifier = imp.specifier;
          const hitsFeature = /(?:^|\/)features\//.test(specifier);
          const hitsForbidden = forbiddenTokens.some(
            (token) => specifier === token || specifier.startsWith(`${token}/`) || specifier.endsWith(`/${token}`),
          );
          if (!hitsFeature && !hitsForbidden) continue;
          diagnostics.push({
            severity,
            code: `arch-rule-${rule.id}`,
            errorCode: "SC4204",
            file: source.file,
            line: imp.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": shared utility "${normalized}" must not import "${specifier}" (database, command ledger, or feature slice).`,
            suggestion: "Keep src/shared/ pure (contracts, tokens, pure helpers); place persistence and business rules in src/features/<feature>/ or src/host/.",
          });
          reported = true;
        }
        if (!reported) {
          for (const token of forbiddenTokens) {
            const idHit = summary.identifiers.find((id) => id.name === token);
            const strHit = idHit
              ? undefined
              : summary.stringChunks.find(
                  (chunk) =>
                    chunk.text === token
                    || chunk.text.startsWith(`${token}/`)
                    || chunk.text.endsWith(`/${token}`)
                    || chunk.text.includes(token),
                );
            const hitLine = idHit?.line ?? strHit?.line;
            if (hitLine === undefined) continue;
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4204",
              file: source.file,
              line: hitLine,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": shared utility "${normalized}" references business/IO primitive "${token}".`,
              suggestion: "Move persistence and command orchestration into the owning feature slice or src/host/.",
            });
            break;
          }
        }
      }
      continue;
    }

    if (rule.kind === "forbid-unowned-src-files") {
      const allowPaths = (rule.allowPaths ?? [
        "app.module.ts",
        "application.ts",
        "index.ts",
        "main.ts",
        "host/",
        "shared/",
        "aspects/",
        "delivery-host.ts",
        "worker-host.ts",
      ]).map((entry) => entry.replaceAll("\\", "/").replace(/^\.\//, ""));
      const ownedFiles = new Set<string>();
      const ownedDirs = new Set<string>();
      const registerOwnedFile = (raw: string | undefined) => {
        if (!raw) return;
        const norm = raw.replaceAll("\\", "/").replace(/^\.\//, "");
        ownedFiles.add(norm);
      };
      for (const mod of input.graph.modules) {
        const normModFile = mod.file.replaceAll("\\", "/").replace(/^\.\//, "");
        ownedFiles.add(normModFile);
        const lastSlash = normModFile.lastIndexOf("/");
        if (lastSlash > 0) {
          ownedDirs.add(normModFile.slice(0, lastSlash + 1));
        }
        registerOwnedFile(mod.featureSpec?.file);
        for (const p of mod.providers) registerOwnedFile(p.file);
        for (const c of mod.controllers) registerOwnedFile(c.file);
        for (const cmd of mod.commands) registerOwnedFile(cmd.file);
        for (const asp of mod.aspects ?? []) registerOwnedFile(asp.file);
        for (const cmd of mod.commands) {
          for (const asp of cmd.aspects ?? []) registerOwnedFile(asp.file);
        }
        for (const ctrl of mod.controllers) {
          for (const route of ctrl.routes) {
            for (const asp of route.aspects ?? []) registerOwnedFile(asp.file);
          }
        }
        for (const job of mod.jobs ?? []) {
          for (const asp of job.aspects ?? []) registerOwnedFile(asp.file);
        }
        for (const handlerFile of input.graph.moduleHandlerFiles?.[mod.name] ?? []) {
          registerOwnedFile(handlerFile);
        }
      }
      for (const source of input.sourceFiles ?? []) {
        const norm = source.file.replaceAll("\\", "/").replace(/^\.\//, "");
        if (
          /(?:^|\/)(?:web|client|browser|frontend|generated|dist|node_modules)\//.test(norm)
          || /\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)
          || /\.(?:svelte|vue)$/.test(norm)
        ) {
          continue;
        }
        const isAllowed = allowPaths.some((allowed) =>
          allowed.endsWith("/") ? norm.startsWith(allowed) : norm === allowed,
        );
        const isOwned =
          ownedFiles.has(norm)
          || [...ownedDirs].some((dir) => norm.startsWith(dir));
        if (!isAllowed && !isOwned) {
          const rootAppMod = input.graph.modules.find((m) =>
            (m.tags ?? []).includes("type:app") || m.name === "app" || m.name === "application-root");
          const exportedModuleSymbol = getSummary(source.file, source.content).exportedModuleClassName;
          let sc4205Fix: Diagnostic["fix"] | undefined;
          if (rootAppMod && exportedModuleSymbol) {
            const rootDir = posix.dirname(rootAppMod.file.replaceAll("\\", "/").replace(/^\.\//, ""));
            const relImport = posix.relative(rootDir === "." ? "" : rootDir, norm).replace(/\.(?:ts|mts|cts)$/, "");
            const importPath = relImport.startsWith(".") ? relImport : `./${relImport}`;
            sc4205Fix = {
              type: "add_module_import",
              targetFile: rootAppMod.file,
              module: rootAppMod.name,
              importPath,
              symbol: exportedModuleSymbol,
              targetModule: rootAppMod.name,
            };
          }
          diagnostics.push({
            severity,
            code: `arch-rule-${rule.id}`,
            errorCode: "SC4205",
            file: source.file,
            line: 1,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": source file "${norm}" is not owned by any declared @Module feature slice or allowed host entry.`,
            suggestion: "Move feature logic under src/features/<feature>/ or declare it inside a @Module, or place pure helpers under src/shared/.",
            ...(sc4205Fix ? { fix: sc4205Fix } : {}),
          });
        }
      }
      continue;
    }

    if (rule.kind === "forbid-client-write-bypass") {
      const clientPrefixes = (rule.clientPaths ?? ["web/", "client/", "browser/", "frontend/"])
        .map((entry) => entry.replaceAll("\\", "/").replace(/^\.\//, ""));
      const findClientBypass = (summary: ParsedArchSourceSummary): { readonly label: string; readonly line: number } | null => {
        const srKeyIdLine = summary.identifiers.find((id) => id.name === "SUPABASE_SERVICE_ROLE_KEY")?.line;
        const srKeyStrLine = summary.stringChunks.find((c) => /\bSUPABASE_SERVICE_ROLE_KEY\b/u.test(c.text))?.line;
        const srKeyLine =
          srKeyIdLine !== undefined && srKeyStrLine !== undefined
            ? Math.min(srKeyIdLine, srKeyStrLine)
            : (srKeyIdLine ?? srKeyStrLine);
        if (srKeyLine !== undefined) {
          return { label: "SUPABASE_SERVICE_ROLE_KEY", line: srKeyLine };
        }
        if (summary.nonExemptServiceRoleLines[0] !== undefined) {
          return { label: "service_role", line: summary.nonExemptServiceRoleLines[0] };
        }
        const controlLine = summary.stringChunks.find((c) => c.text.includes("/_supacloud/control/"))?.line;
        if (controlLine !== undefined) {
          return { label: "/_supacloud/control/", line: controlLine };
        }
        const sqlHostLine = summary.identifiers.find((id) => id.name === "createBunSqlHost")?.line;
        if (sqlHostLine !== undefined) {
          return { label: "createBunSqlHost", line: sqlHostLine };
        }
        const zenstackLine =
          summary.imports.find(
            (imp) => imp.specifier === "@supacloud/db-zenstack" || imp.specifier.startsWith("@supacloud/db-zenstack/"),
          )?.line
          ?? summary.stringChunks.find((c) => /^@supacloud\/db-zenstack(?:\/.*)?$/u.test(c.text))?.line;
        if (zenstackLine !== undefined) {
          return { label: "@supacloud/db-zenstack", line: zenstackLine };
        }
        const commandsLine =
          summary.imports.find(
            (imp) => imp.specifier === "@supacloud/commands" || imp.specifier.startsWith("@supacloud/commands/"),
          )?.line
          ?? summary.stringChunks.find((c) => /^@supacloud\/commands(?:\/.*)?$/u.test(c.text))?.line;
        if (commandsLine !== undefined) {
          return { label: "@supacloud/commands", line: commandsLine };
        }
        return null;
      };
      for (const source of input.sourceFiles ?? []) {
        const norm = source.file.replaceAll("\\", "/").replace(/^\.\//, "");
        const isClient =
          clientPrefixes.some((prefix) => norm.startsWith(prefix) || norm.includes(`/${prefix}`))
          || /\.(?:client\.(?:ts|js)|tsx|vue|svelte)$/.test(norm);
        if (!isClient) continue;
        const bypassHit = findClientBypass(getSummary(source.file, source.content));
        if (!bypassHit) continue;
        diagnostics.push({
          severity,
          code: `arch-rule-${rule.id}`,
          errorCode: "SC4206",
          file: source.file,
          line: bypassHit.line,
          message:
            rule.message
            ?? `Architecture rule "${rule.id}": client/frontend file "${norm}" references "${bypassHit.label}", bypassing server command governance or leaking privileged credentials.`,
          suggestion: "Use @supacloud/js or generated/slices.ts with an authenticated session; never expose service_role or server DB/command primitives to client code.",
          ...(bypassHit.label === "SUPABASE_SERVICE_ROLE_KEY"
            ? {
                fix: {
                  type: "replace_client_service_role_env" as const,
                  targetFile: source.file,
                },
              }
            : {}),
        });
      }
      continue;
    }

    if (rule.kind === "forbid-cross-feature-table-write") {
      const normalizeIdent = (raw: string): string => raw.toLowerCase().replace(/[^a-z0-9]/g, "");
      const singularizeKey = (norm: string): string => {
        if (normendsWithIes(norm)) return `${norm.slice(0, -3)}y`;
        if ((norm.endsWith("ses") || norm.endsWith("xes") || norm.endsWith("zes")) && norm.length > 3) return norm.slice(0, -2);
        if (norm.endsWith("s") && !norm.endsWith("ss") && norm.length > 1) return norm.slice(0, -1);
        return norm;
      };
      function normendsWithIes(norm: string): boolean {
        return norm.endsWith("ies") && norm.length > 3;
      }
      const registerOwnerKeys = (map: Map<string, string>, key: string, ownerModule: string) => {
        const norm = normalizeIdent(key);
        if (!norm) return;
        const sing = singularizeKey(norm);
        map.set(norm, ownerModule);
        map.set(sing, ownerModule);
        map.set(`${sing}s`, ownerModule);
      };

      const ownerByKey = new Map<string, string>();
      const allowModules = new Set(rule.allowModules ?? []);
      const modDirEntries: Array<{ readonly dir: string; readonly moduleName: string; readonly skip: boolean }> = [];

      for (const mod of input.graph.modules) {
        const normModFile = mod.file.replaceAll("\\", "/").replace(/^\.\//, "");
        const lastSlash = normModFile.lastIndexOf("/");
        const modDir = lastSlash > 0 ? normModFile.slice(0, lastSlash + 1) : "";
        const isRootApp = mod.name === "app" || (mod.tags ?? []).includes("type:app") || modDir === "";
        const isTxModule =
          (mod.tags ?? []).includes("type:tx-command")
          || allowModules.has(mod.name)
          || mod.commands.some((cmd) => cmd.className.endsWith("TxCommand"));

        if (modDir !== "" && !isRootApp) {
          modDirEntries.push({ dir: modDir, moduleName: mod.name, skip: isTxModule });
        }
        if (!isRootApp && !isTxModule) {
          registerOwnerKeys(ownerByKey, mod.name, mod.name);
        }
      }

      if (input.catalog) {
        const moduleNameByKey = new Map<string, string>(ownerByKey);
        for (const model of input.catalog.models) {
          if (model.ignored) continue;
          const byModel = moduleNameByKey.get(normalizeIdent(model.name)) ?? moduleNameByKey.get(singularizeKey(normalizeIdent(model.name)));
          const byTable = moduleNameByKey.get(normalizeIdent(model.table)) ?? moduleNameByKey.get(singularizeKey(normalizeIdent(model.table)));
          const resolvedOwner = byTable ?? byModel;
          if (resolvedOwner) {
            registerOwnerKeys(ownerByKey, model.name, resolvedOwner);
            registerOwnerKeys(ownerByKey, model.table, resolvedOwner);
          }
        }
      }

      if (rule.tableOwnership) {
        for (const [tableOrModel, ownerMod] of Object.entries(rule.tableOwnership)) {
          registerOwnerKeys(ownerByKey, tableOrModel, ownerMod);
        }
      }

      const sqlWriteRegex = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:"?public"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;

      for (const source of input.sourceFiles ?? []) {
        const norm = source.file.replaceAll("\\", "/").replace(/^\.\//, "");
        if (/\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)) continue;
        if (/^(?:web|client|browser|frontend)\//.test(norm)) continue;
        const ownerEntry = modDirEntries.find((entry) => norm.startsWith(entry.dir));
        if (!ownerEntry || ownerEntry.skip) continue;

        const summary = getSummary(source.file, source.content);
        let matchedTarget: { readonly label: string; readonly owner: string; readonly line: number } | undefined;
        for (const writeCall of summary.dbModelWrites) {
          const normTarget = normalizeIdent(writeCall.model);
          const targetOwner = ownerByKey.get(normTarget) ?? ownerByKey.get(singularizeKey(normTarget));
          if (targetOwner && targetOwner !== ownerEntry.moduleName) {
            matchedTarget = { label: writeCall.model, owner: targetOwner, line: writeCall.line };
            break;
          }
        }
        if (!matchedTarget) {
          for (const chunk of summary.stringChunks) {
            sqlWriteRegex.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = sqlWriteRegex.exec(chunk.text)) !== null) {
              const rawTarget = m[1];
              if (!rawTarget || rawTarget === "__expr__") continue;
              const normTarget = normalizeIdent(rawTarget);
              const targetOwner = ownerByKey.get(normTarget) ?? ownerByKey.get(singularizeKey(normTarget));
              if (targetOwner && targetOwner !== ownerEntry.moduleName) {
                matchedTarget = { label: rawTarget, owner: targetOwner, line: chunk.line };
                break;
              }
            }
            if (matchedTarget) break;
          }
        }

        if (matchedTarget) {
          diagnostics.push({
            severity,
            code: `arch-rule-${rule.id}`,
            errorCode: "SC4207",
            file: source.file,
            line: matchedTarget.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": module "${ownerEntry.moduleName}" writes table/model "${matchedTarget.label}" owned by module "${matchedTarget.owner}".`,
            suggestion: `Delegate mutations to an exported Port/Command of module "${matchedTarget.owner}", or use \`supacloud app generate --kind tx-command\` for cross-model atomic transactions.`,
          });
        }
      }
      continue;
    }

    if (rule.kind === "forbid-cross-feature-deep-import") {
      const stripExt = (p: string): string => p.replace(/\.(?:ts|mts|cts|js|mjs)$/, "");
      const normFeaturePath = (p: string): string =>
        p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^src\//, "");

      const moduleFiles = new Set<string>();
      const txCommandFeatures = new Set<string>();
      const allowedModuleSet = new Set(rule.allowModules ?? []);
      const allowedPublicSet = new Set(
        (rule.allowPublicFiles ?? []).map((entry) => stripExt(normFeaturePath(entry))),
      );

      for (const mod of input.graph.modules) {
        const modNorm = normFeaturePath(mod.file);
        moduleFiles.add(stripExt(modNorm));
        const modMatch = /^features\/([^/]+)\//.exec(modNorm);
        const modFeature = modMatch?.[1];
        if (
          modFeature
          && ((mod.tags ?? []).includes("type:tx-command") || allowedModuleSet.has(mod.name))
        ) {
          txCommandFeatures.add(modFeature);
        }
      }

      const publicBaseRegex = /^(?:index|module|contracts|tokens|ports|types)$|\.(?:contracts|schema|ports|tokens|types|module)$/;
      const sharedFeatureNames = new Set(["shared", "common", "lib", "utils"]);

      for (const source of input.sourceFiles ?? []) {
        const norm = normFeaturePath(source.file);
        if (/\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)) continue;
        const ownerMatch = /^features\/([^/]+)\//.exec(norm);
        if (!ownerMatch?.[1]) continue;
        const ownerFeature = ownerMatch[1];
        if (sharedFeatureNames.has(ownerFeature) || txCommandFeatures.has(ownerFeature) || allowedModuleSet.has(ownerFeature)) {
          continue;
        }

        const summary = getSummary(source.file, source.content);
        for (const imp of summary.imports) {
          if (imp.typeOnly) continue;
          const specifier = imp.specifier;
          if (!specifier.startsWith(".")) continue;
          const resolved = stripExt(posix.normalize(posix.join(posix.dirname(norm), specifier)));
          const targetMatch = /^features\/([^/]+)\/(.+)$/.exec(resolved);
          if (!targetMatch?.[1] || !targetMatch[2]) continue;
          const targetFeature = targetMatch[1];
          const targetRest = targetMatch[2];
          if (targetFeature === ownerFeature || sharedFeatureNames.has(targetFeature)) {
            continue;
          }

          const baseName = basename(targetRest);
          const isPublic =
            moduleFiles.has(resolved)
            || allowedPublicSet.has(resolved)
            || publicBaseRegex.test(baseName)
            || targetRest === `${targetFeature}.module`;

          if (!isPublic) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4208",
              file: source.file,
              line: imp.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": feature "${ownerFeature}" deeply imports internal file "${specifier}" from feature "${targetFeature}".`,
              suggestion: `Import shared contracts from "../${targetFeature}/${targetFeature}.contracts" or depend on an exported port via @Module({ imports: [...] }).`,
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "forbid-unguarded-mutation-route") {
      const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
      const allowPaths = rule.allowPaths ?? [
        "/auth",
        "/login",
        "/logout",
        "/webhook",
        "/webhooks",
        "/health",
        "/search",
        "/query",
        "/graphql",
      ];
      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;
        if (rule.allowModules?.includes(mod.name)) continue;
        for (const ctrl of mod.controllers) {
          if (rule.controllers && rule.controllers.length > 0 && !rule.controllers.includes(ctrl.className)) continue;
          const content = lookupSourceContent(ctrl.file);
          for (const route of ctrl.routes) {
            const method = route.method.toUpperCase();
            if (!MUTATING_METHODS.has(method)) continue;
            const hasGovernedCommand =
              Boolean(route.command)
              || Boolean(featureTransitionForRoute(mod, ctrl, route)?.command)
              || (Boolean(route.permission) && route.idempotency === "required");
            if (hasGovernedCommand) continue;
            const fullPath = `${ctrl.path.replace(/\/$/, "")}/${route.path.replace(/^\//, "")}`.replace(/\/+/g, "/") || "/";
            const normalizedPath = fullPath.toLowerCase();
            const isAllowed = allowPaths.some((allowed) => {
              const normAllowed = allowed.toLowerCase();
              return normalizedPath === normAllowed
                || normalizedPath.startsWith(`${normAllowed}/`)
                || normalizedPath.includes(`${normAllowed}/`)
                || normalizedPath.endsWith(normAllowed);
            });
            if (isAllowed) continue;
            const line = content
              ? findControllerRouteDecoratorLine(
                  getSummary(ctrl.file, content),
                  content,
                  ctrl.file,
                  ctrl.className,
                  route.handler,
                  method,
                )
              : 1;
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4209",
              file: ctrl.file,
              line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Mutating route ${method} ${fullPath} on "${ctrl.className}" has no bound @Command, bypassing permission/transaction/idempotency/audit AOP.`,
              suggestion: `Bind a Durable @Command on ${method} ${fullPath} (command: YourCommand), or allow-list non-mutating/auth/webhook paths via allowPaths.`,
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "module-dependency") {
      const outboundByConsumer = new Map<string, ModuleFabricAccessEdge[]>();
      for (const targetMod of input.graph.modules) {
        for (const edge of collectModuleConsumers(input.graph, targetMod)) {
          const list = outboundByConsumer.get(edge.consumer.name) ?? [];
          list.push(edge);
          outboundByConsumer.set(edge.consumer.name, list);
        }
      }
      const describeEdge = (edge: ModuleFabricAccessEdge): string => {
        switch (edge.kind) {
          case "direct-import":
            return `direct @Module import`;
          case "re-exported-module":
            return `re-exported module chain ${edge.chain.join(" -> ")}`;
          case "re-exported-provider":
            return `re-exported provider "${edge.token}"`;
          case "root-provider":
            return `providedIn: "root" provider "${edge.token}"`;
          case "transitive-import":
            return `transitive import chain ${edge.chain.join(" -> ")}`;
        }
      };

      for (const mod of input.graph.modules) {
        if (rule.fromModules && rule.fromModules.length > 0) {
          if (!rule.fromModules.includes(mod.name)) continue;
        } else if (mod.className === "SupaCloudRootProviders") {
          continue;
        }
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) {
          continue;
        }

        const outboundEdges = outboundByConsumer.get(mod.name) ?? [];
        for (const edge of outboundEdges) {
          const target = edge.target;
          const targetTags = target.tags ?? [];
          const directRemoveFix: Diagnostic["fix"] | undefined = edge.kind === "direct-import"
            ? {
                type: "remove_module_import",
                targetFile: mod.file,
                targetModule: mod.name,
                importedModule: target.name,
                importedSymbol: target.className,
              }
            : undefined;

          if (rule.forbidDependOnModules?.includes(target.name)) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4217",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}" forbids module "${mod.name}" from depending on module "${target.name}" (${describeEdge(edge)}).`,
              suggestion: `Remove "${target.name}" from "${mod.name}" dependencies or invert the dependency via an application port.`,
              ...(directRemoveFix ? { fix: directRemoveFix } : {}),
            });
            continue;
          }

          const forbiddenTag = rule.forbidDependOnModulesWithTags?.find((t) => targetTags.includes(t));
          if (forbiddenTag !== undefined) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4217",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}" forbids module "${mod.name}" from depending on module "${target.name}" carrying forbidden tag "${forbiddenTag}" (${describeEdge(edge)}).`,
              suggestion: `Remove dependency on "${target.name}" or extract shared contracts into an allowed module layer.`,
              ...(directRemoveFix ? { fix: directRemoveFix } : {}),
            });
            continue;
          }

          if (target.className === "SupaCloudRootProviders") {
            continue;
          }

          if (
            rule.onlyDependOnModules
            && rule.onlyDependOnModules.length > 0
            && !rule.onlyDependOnModules.includes(target.name)
          ) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4217",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": module "${mod.name}" may only depend on [${rule.onlyDependOnModules.join(", ")}], but depends on "${target.name}" (${describeEdge(edge)}).`,
              suggestion: `Remove dependency on "${target.name}" or add "${target.name}" to onlyDependOnModules if architecturally permitted.`,
              ...(directRemoveFix ? { fix: directRemoveFix } : {}),
            });
            continue;
          }

          if (
            rule.onlyDependOnModulesWithTags
            && rule.onlyDependOnModulesWithTags.length > 0
            && !rule.onlyDependOnModulesWithTags.some((t) => targetTags.includes(t))
          ) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4217",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": module "${mod.name}" may only depend on modules tagged [${rule.onlyDependOnModulesWithTags.join(", ")}], but "${target.name}" has tags [${targetTags.join(", ") || "none"}] (${describeEdge(edge)}).`,
              suggestion: `Depend only on modules carrying [${rule.onlyDependOnModulesWithTags.join(", ")}] or tag "${target.name}" appropriately.`,
              ...(directRemoveFix ? { fix: directRemoveFix } : {}),
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "require-naming-convention") {
      const nc = rule.namingConventions;
      const ctrlRegex = nc.controllerClassPattern !== undefined ? new RegExp(nc.controllerClassPattern) : undefined;
      const cmdRegex = nc.commandClassPattern !== undefined ? new RegExp(nc.commandClassPattern) : undefined;
      const jobRegex = nc.jobClassPattern !== undefined ? new RegExp(nc.jobClassPattern) : undefined;
      const rawRoutePrefix = nc.routePathPrefix?.trim();
      const normalizedRoutePrefix = rawRoutePrefix === undefined
        ? undefined
        : rawRoutePrefix === "/"
          ? "/"
          : (rawRoutePrefix.startsWith("/") ? rawRoutePrefix : `/${rawRoutePrefix}`).replace(/\/+$/, "");

      for (const mod of input.graph.modules) {
        if (mod.className === "SupaCloudRootProviders") continue;
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;

        for (const ctrl of mod.controllers) {
          if (ctrlRegex && !ctrlRegex.test(ctrl.className)) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: ctrl.file,
              line: 1,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Controller class "${ctrl.className}" in module "${mod.name}" must match pattern /${nc.controllerClassPattern!}/.`,
              suggestion: `Rename "${ctrl.className}" to match /${nc.controllerClassPattern!}/.`,
            });
          }
          if (normalizedRoutePrefix !== undefined && normalizedRoutePrefix !== "/") {
            for (const route of ctrl.routes) {
              const fullPath = joinRoutePaths(ctrl.path, route.path);
              if (fullPath !== normalizedRoutePrefix && !fullPath.startsWith(`${normalizedRoutePrefix}/`)) {
                diagnostics.push({
                  severity,
                  code: `arch-rule-${rule.id}`,
                  errorCode: "SC4216",
                  file: ctrl.file,
                  line: 1,
                  message:
                    rule.message
                    ?? `Architecture rule "${rule.id}": Route ${route.method} ${fullPath} on "${ctrl.className}" in module "${mod.name}" must start with path prefix "${normalizedRoutePrefix}".`,
                  suggestion: `Mount "${ctrl.className}" or route "${route.handler}" under "${normalizedRoutePrefix}".`,
                });
              }
            }
          }
        }

        for (const cmd of mod.commands) {
          if (cmdRegex && !cmdRegex.test(cmd.className)) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: cmd.file ?? mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Command class "${cmd.className}" in module "${mod.name}" must match pattern /${nc.commandClassPattern!}/.`,
              suggestion: `Rename "${cmd.className}" to match /${nc.commandClassPattern!}/.`,
            });
          }
          if (
            nc.commandNamePrefixMode === "module"
            && !cmd.name.startsWith(`${mod.name}.`)
            && !cmd.name.startsWith(`${mod.name}:`)
          ) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: cmd.file ?? mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Command "${cmd.name}" (${cmd.className}) in module "${mod.name}" must be prefixed with "${mod.name}." or "${mod.name}:".`,
              suggestion: `Rename command "${cmd.name}" to "${mod.name}.${cmd.name}".`,
            });
          }
        }

        for (const job of mod.jobs ?? []) {
          if (jobRegex && !jobRegex.test(job.className)) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Job class "${job.className}" in module "${mod.name}" must match pattern /${nc.jobClassPattern!}/.`,
              suggestion: `Rename "${job.className}" to match /${nc.jobClassPattern!}/.`,
            });
          }
          if (
            nc.jobNamePrefixMode === "module"
            && !job.name.startsWith(`${mod.name}.`)
            && !job.name.startsWith(`${mod.name}:`)
          ) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Job "${job.name}" (${job.className}) in module "${mod.name}" must be prefixed with "${mod.name}." or "${mod.name}:".`,
              suggestion: `Rename job "${job.name}" to "${mod.name}.${job.name}".`,
            });
          }
        }
      }
      continue;
    }
    if (rule.kind === "can-only-be-used-from") {
      const targetMods = new Set(rule.targetModules ?? []);
      const targetTokens = new Set(rule.targetTokens ?? []);
      const allowedMods = new Set(rule.allowedModules ?? []);
      const allowedTags = new Set(rule.allowedTags ?? []);
      const patternRe = rule.targetImportPattern ? new RegExp(rule.targetImportPattern) : undefined;
      const isCallerAllowed = (modName: string, tags: readonly string[]): boolean => {
        if (targetMods.has(modName)) return true;
        if (allowedMods.has(modName)) return true;
        if (tags.some((t) => allowedTags.has(t))) return true;
        return false;
      };
      for (const mod of input.graph.modules) {
        const modTags = mod.tags ?? [];
        if (isCallerAllowed(mod.name, modTags)) continue;
        for (const imp of mod.imports) {
          if (targetMods.has(imp)) {
            const importedNode = input.graph.modules.find((m) => m.name === imp);
            diagnostics.push({
              severity,
              code: "arch-can-only-be-used-from",
              errorCode: "SC4240",
              docsUrl: "https://supacloud.dev/errors/SC4240",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": module "${mod.name}" is not allowed to import restricted module "${imp}".`,
              suggestion: `Restrict access to "${imp}" callers listed in allowedModules/allowedTags, or remove the import.`,
              fix: {
                type: "remove_module_import",
                targetFile: mod.file,
                targetModule: mod.name,
                importedModule: imp,
                ...(importedNode?.className ? { importedSymbol: importedNode.className } : {}),
              },
            });
          }
        }
        if (targetTokens.size > 0) {
          const checkDeps = (ownerLabel: string, deps: readonly string[], file: string, line?: number): void => {
            for (const dep of deps) {
              if (!targetTokens.has(dep)) continue;
              diagnostics.push({
                severity,
                code: "arch-can-only-be-used-from",
                errorCode: "SC4240",
                docsUrl: "https://supacloud.dev/errors/SC4240",
                file,
                ...(line !== undefined ? { line } : {}),
                message:
                  rule.message
                  ?? `Architecture rule "${rule.id}": ${ownerLabel} in module "${mod.name}" cannot inject restricted token "${dep}".`,
                suggestion: `Inject "${dep}" only from allowedModules/allowedTags.`,
              });
            }
          };
          for (const p of mod.providers) {
            const pDeps = p.useExisting ? [...p.deps, p.useExisting] : p.deps;
            checkDeps(`provider "${p.token}"`, pDeps, p.file, p.line);
          }
          for (const c of mod.controllers) checkDeps(`controller "${c.className}"`, c.deps, c.file);
          const modWovenAspects: AspectRefNode[] = [
            ...(mod.aspects ?? []),
            ...mod.controllers.flatMap((c) => [...(c.aspects ?? []), ...c.routes.flatMap((r) => r.aspects ?? [])]),
            ...mod.commands.flatMap((cmd) => cmd.aspects ?? []),
            ...(mod.jobs ?? []).flatMap((job) => job.aspects ?? []),
          ];
          for (const asp of modWovenAspects) {
            if (asp.deps && asp.deps.length > 0) {
              checkDeps(`aspect "${asp.name}"`, asp.deps, asp.file ?? mod.file, mod.line);
            }
          }
        }
        if (patternRe) {
          const candidateFiles = new Set<string>([
            mod.file.replaceAll("\\", "/"),
            ...mod.providers.map((p) => p.file.replaceAll("\\", "/")),
            ...mod.controllers.map((c) => c.file.replaceAll("\\", "/")),
          ]);
          for (const file of candidateFiles) {
            const content = lookupSourceContent(file);
            if (!content) continue;
            for (const imp of getSummary(file, content).imports) {
              const specifier = imp.specifier;
              if (!specifier || !patternRe.test(specifier)) continue;
              diagnostics.push({
                severity,
                code: "arch-can-only-be-used-from",
                errorCode: "SC4240",
                docsUrl: "https://supacloud.dev/errors/SC4240",
                file,
                line: imp.line,
                message:
                  rule.message
                  ?? `Architecture rule "${rule.id}": module "${mod.name}" is not allowed to import "${specifier}".`,
                suggestion: `Move this usage into an allowed module or widen allowedModules/allowedTags.`,
              });
            }
          }
        }
      }
      continue;
    }

    if (rule.kind === "require-operation-aspects") {
      const targetSet = new Set(rule.targets ?? ["route", "command", "job"]);
      const methodSet = rule.methods && rule.methods.length > 0 ? new Set(rule.methods) : undefined;
      const resolveRole = (aspect: AspectRefNode): AspectSemanticRole | undefined =>
        aspect.role ?? BUILTIN_ASPECT_INTRINSIC_META[aspect.name]?.role;
      const verifyAspects = (
        ownerLabel: string,
        effectiveAspects: readonly AspectRefNode[],
        file: string,
        line?: number,
      ): void => {
        const names = new Set(effectiveAspects.map((a) => a.name));
        const roles = new Set(
          effectiveAspects
            .map((a) => resolveRole(a))
            .filter((r): r is AspectSemanticRole => r !== undefined),
        );
        for (const reqName of rule.requireAspects ?? []) {
          if (!names.has(reqName)) {
            diagnostics.push({
              severity,
              code: "arch-require-operation-aspects",
              errorCode: "SC4241",
              docsUrl: "https://supacloud.dev/errors/SC4241",
              file,
              ...(line !== undefined ? { line } : {}),
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": ${ownerLabel} must bind required aspect "${reqName}".`,
              suggestion: `Bind "${reqName}" explicitly, via defaultAspects/aspectPolicies, or via a fabric.`,
            });
          }
        }
        for (const reqRole of rule.requireRoles ?? []) {
          if (!roles.has(reqRole)) {
            diagnostics.push({
              severity,
              code: "arch-require-operation-aspects",
              errorCode: "SC4241",
              docsUrl: "https://supacloud.dev/errors/SC4241",
              file,
              ...(line !== undefined ? { line } : {}),
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": ${ownerLabel} must bind an aspect with role "${reqRole}".`,
              suggestion: `Weave a static aspect declaring role: "${reqRole}" onto ${ownerLabel}.`,
            });
          }
        }
      };

      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;
        const modAspects = mod.aspects ?? [];
        if (targetSet.has("route")) {
          for (const ctrl of mod.controllers) {
            if (rule.controllers && rule.controllers.length > 0 && !rule.controllers.includes(ctrl.className)) continue;
            for (const route of ctrl.routes) {
              if (methodSet && !methodSet.has(route.method)) continue;
              const featureTransition = featureTransitionForRoute(mod, ctrl, route);
              const boundCmdRef = route.command ?? featureTransition?.command;
              const boundCmd = boundCmdRef === undefined
                ? undefined
                : mod.commands.find((c) => c.className === boundCmdRef || c.name === boundCmdRef);
              if (rule.exemptCommandBoundRoutes === true && boundCmdRef !== undefined) continue;
              if (rule.skipPublicRoutes === true) {
                const effectivePerm = route.permission ?? boundCmd?.permission ?? featureTransition?.permission;
                const effectiveAuth = route.auth ?? (effectivePerm === undefined ? "public" : "permission");
                if (effectiveAuth === "public") continue;
              }
              verifyAspects(
                `route ${route.method} ${joinRoutePaths(ctrl.path, route.path)} on "${ctrl.className}"`,
                [...modAspects, ...(ctrl.aspects ?? []), ...(route.aspects ?? []), ...(boundCmd?.aspects ?? [])],
                ctrl.file,
              );
            }
          }
        }
        if (targetSet.has("command")) {
          for (const cmd of mod.commands) {
            verifyAspects(
              `command "${cmd.name}"`,
              [...modAspects, ...(cmd.aspects ?? [])],
              cmd.file ?? mod.file,
              mod.line,
            );
          }
        }
        if (targetSet.has("job")) {
          for (const job of mod.jobs ?? []) {
            verifyAspects(
              `job "${job.name}"`,
              [...modAspects, ...(job.aspects ?? [])],
              job.file ?? mod.file,
              job.line ?? mod.line,
            );
          }
        }
      }
      continue;
    }

    if (rule.kind === "experimental-api") {
      const expMods = new Set(rule.experimentalModules ?? []);
      const expTokens = new Set(rule.experimentalTokens ?? []);
      const allowMods = new Set(rule.allowModules ?? []);
      const allowTags = new Set(rule.allowTags ?? []);
      const patternRe = rule.experimentalImportPattern ? new RegExp(rule.experimentalImportPattern) : undefined;
      const isAllowed = (modName: string, tags: readonly string[]): boolean =>
        allowMods.has(modName) || tags.some((t) => allowTags.has(t));

      for (const mod of input.graph.modules) {
        const modTags = mod.tags ?? [];
        if (isAllowed(mod.name, modTags)) continue;
        for (const imp of mod.imports) {
          if (!expMods.has(imp) || imp === mod.name) continue;
          const importedNode = input.graph.modules.find((m) => m.name === imp);
          diagnostics.push({
            severity,
            code: "arch-experimental-api",
            errorCode: "SC4242",
            docsUrl: "https://supacloud.dev/errors/SC4242",
            file: mod.file,
            line: mod.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": module "${mod.name}" imports experimental module "${imp}".`,
            suggestion: `Replace "${imp}" with a stable API or opt in via allowModules/allowTags.`,
            fix: {
              type: "remove_module_import",
              targetFile: mod.file,
              targetModule: mod.name,
              importedModule: imp,
              ...(importedNode?.className ? { importedSymbol: importedNode.className } : {}),
            },
          });
        }
        if (expTokens.size > 0) {
          const checkExpDeps = (ownerLabel: string, deps: readonly string[], file: string, line?: number): void => {
            for (const dep of deps) {
              if (!expTokens.has(dep)) continue;
              diagnostics.push({
                severity,
                code: "arch-experimental-api",
                errorCode: "SC4242",
                docsUrl: "https://supacloud.dev/errors/SC4242",
                file,
                ...(line !== undefined ? { line } : {}),
                message:
                  rule.message
                  ?? `Architecture rule "${rule.id}": ${ownerLabel} in module "${mod.name}" depends on experimental token "${dep}".`,
                suggestion: `Migrate off "${dep}" or opt in via allowModules/allowTags.`,
              });
            }
          };
          for (const p of mod.providers) {
            const pDeps = p.useExisting ? [...p.deps, p.useExisting] : p.deps;
            checkExpDeps(`provider "${p.token}"`, pDeps, p.file, p.line);
          }
          for (const c of mod.controllers) checkExpDeps(`controller "${c.className}"`, c.deps, c.file);
          const modExpAspects: AspectRefNode[] = [
            ...(mod.aspects ?? []),
            ...mod.controllers.flatMap((c) => [...(c.aspects ?? []), ...c.routes.flatMap((r) => r.aspects ?? [])]),
            ...mod.commands.flatMap((cmd) => cmd.aspects ?? []),
            ...(mod.jobs ?? []).flatMap((job) => job.aspects ?? []),
          ];
          for (const asp of modExpAspects) {
            if (asp.deps && asp.deps.length > 0) {
              checkExpDeps(`aspect "${asp.name}"`, asp.deps, asp.file ?? mod.file, mod.line);
            }
          }
        }
        if (patternRe) {
          const candidateFiles = new Set<string>([
            mod.file.replaceAll("\\", "/"),
            ...mod.providers.map((p) => p.file.replaceAll("\\", "/")),
            ...mod.controllers.map((c) => c.file.replaceAll("\\", "/")),
          ]);
          for (const file of candidateFiles) {
            const content = lookupSourceContent(file);
            if (!content) continue;
            for (const imp of getSummary(file, content).imports) {
              const specifier = imp.specifier;
              if (!specifier || !patternRe.test(specifier)) continue;
              diagnostics.push({
                severity,
                code: "arch-experimental-api",
                errorCode: "SC4242",
                docsUrl: "https://supacloud.dev/errors/SC4242",
                file,
                line: imp.line,
                message:
                  rule.message
                  ?? `Architecture rule "${rule.id}": module "${mod.name}" imports experimental module "${specifier}".`,
                suggestion: `Replace "${specifier}" with a stable API or opt in via allowModules/allowTags.`,
              });
            }
          }
        }
      }
      continue;
    }

    if (rule.kind === "naming-convention") {
      const patternRe = rule.pattern ? new RegExp(rule.pattern) : undefined;
      const checkName = (label: string, name: string, file: string, line?: number): void => {
        const failedPrefix = rule.prefix !== undefined && !name.startsWith(rule.prefix);
        const failedSuffix = rule.suffix !== undefined && !name.endsWith(rule.suffix);
        const failedPattern = patternRe !== undefined && !patternRe.test(name);
        if (!failedPrefix && !failedSuffix && !failedPattern) return;
        const expectations: string[] = [];
        if (rule.prefix !== undefined) expectations.push(`prefix "${rule.prefix}"`);
        if (rule.suffix !== undefined) expectations.push(`suffix "${rule.suffix}"`);
        if (rule.pattern !== undefined) expectations.push(`pattern /${rule.pattern}/`);
        diagnostics.push({
          severity,
          code: "arch-naming-convention",
          errorCode: "SC4243",
          docsUrl: "https://supacloud.dev/errors/SC4243",
          file,
          ...(line !== undefined ? { line } : {}),
          message:
            rule.message
            ?? `Architecture rule "${rule.id}": ${label} "${name}" violates naming convention (${expectations.join(", ")}).`,
          suggestion: `Rename ${label} "${name}" to match ${expectations.join(", ")}.`,
        });
      };

      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;
        if (rule.target === "module") checkName("module", mod.name, mod.file, mod.line);
        if (rule.target === "controller") {
          for (const ctrl of mod.controllers) checkName("controller", ctrl.className, ctrl.file);
        }
        if (rule.target === "command") {
          for (const cmd of mod.commands) checkName("command", cmd.name, cmd.file ?? mod.file, mod.line);
        }
        if (rule.target === "job") {
          for (const job of mod.jobs ?? []) checkName("job", job.name, job.file ?? mod.file, job.line ?? mod.line);
        }
        if (rule.target === "query") {
          for (const query of mod.queries) checkName("query", query.name, mod.file, mod.line);
        }
        if (rule.target === "provider") {
          for (const p of mod.providers) checkName("provider", p.token, p.file, p.line);
        }
        if (rule.target === "permission") {
          for (const cmd of mod.commands) {
            if (cmd.permission) checkName("command permission", cmd.permission, cmd.file ?? mod.file, mod.line);
          }
          for (const q of mod.queries) {
            if (q.permission) checkName("query permission", q.permission, mod.file, mod.line);
          }
          for (const ctrl of mod.controllers) {
            for (const route of ctrl.routes) {
              if (route.permission) checkName("route permission", route.permission, ctrl.file);
            }
          }
        }
      }
      continue;
    }

    if (rule.kind === "forbid-sync-heavy-media") {
      const forbiddenLibs = [
        "sharp",
        "jimp",
        "canvas",
        "@napi-rs/canvas",
        "fluent-ffmpeg",
        "ffmpeg-static",
        "pdf-lib",
        "pdfjs-dist",
        "tesseract.js",
        "onnxruntime-node",
      ];
      const maxBase64 = rule.maxInlineBase64Bytes ?? 65_536;
      const base64PropRe = /(?:^|_)(?:base64|content_base64|file_base64|image_base64|video_base64|pdf_base64|audio_base64)$/i;
      const fileContentByPath = new Map((input.sourceFiles ?? []).map((sf) => [sf.file, sf.content] as const));

      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;

        const seenCtrlFiles = new Set<string>();
        for (const ctrl of mod.controllers) {
          if (rule.controllers && rule.controllers.length > 0 && !rule.controllers.includes(ctrl.className)) continue;
          if (!seenCtrlFiles.has(ctrl.file)) {
            seenCtrlFiles.add(ctrl.file);
            const content = fileContentByPath.get(ctrl.file) ?? lookupSourceContent(ctrl.file);
            if (content) {
              const summary = getSummary(ctrl.file, content);
              for (const imp of summary.imports) {
                const specifier = imp.specifier;
                if (forbiddenLibs.some((lib) => specifier === lib || specifier.startsWith(`${lib}/`))) {
                  diagnostics.push({
                    severity,
                    code: "arch-forbid-sync-heavy-media",
                    errorCode: "SC4244",
                    docsUrl: "https://supacloud.dev/errors/SC4244",
                    file: ctrl.file,
                    line: imp.line,
                    message:
                      rule.message
                      ?? `Architecture rule "${rule.id}": controller "${ctrl.className}" imports heavy media library "${specifier}" on the synchronous HTTP path.`,
                    suggestion: "Route image/PDF/video transforms through Rust image-gateway signed URLs or async Media Pipeline / @Job handlers.",
                  });
                }
              }
              if (summary.processImmediatelyTrueLine !== undefined) {
                diagnostics.push({
                  severity,
                  code: "arch-forbid-sync-heavy-media",
                  errorCode: "SC4244",
                  docsUrl: "https://supacloud.dev/errors/SC4244",
                  file: ctrl.file,
                  line: summary.processImmediatelyTrueLine,
                  message:
                    rule.message
                    ?? `Architecture rule "${rule.id}": controller "${ctrl.className}" sets process_immediately: true on the synchronous HTTP path.`,
                  suggestion: "Submit media pipeline jobs asynchronously and poll/subscribe via Realtime or task status endpoints.",
                });
              }
            }
          }

          if (input.graph.routeSchemas) {
            for (const route of ctrl.routes) {
              if (!route.body || route.schemaKinds?.body === "opaque") continue;
              const mapped = ctrl.schemaImports?.[route.body] ?? ctrl.importPath;
              const bodySchema =
                input.graph.routeSchemas[routeSchemaGraphKey(mapped, route.body)]
                ?? input.graph.routeSchemas[routeSchemaGraphKey(ctrl.importPath, route.body)]
                ?? Object.entries(input.graph.routeSchemas).find(([k]) => k.endsWith(`:${route.body}`))?.[1];
              const props = bodySchema && typeof bodySchema === "object" && "properties" in bodySchema
                ? (bodySchema["properties"] as Record<string, unknown> | undefined)
                : undefined;
              if (!props || typeof props !== "object") continue;
              for (const [propName, propVal] of Object.entries(props)) {
                if (!propVal || typeof propVal !== "object" || Array.isArray(propVal)) continue;
                const propRec = propVal as Record<string, unknown>;
                const isBase64 = base64PropRe.test(propName) || propRec["contentEncoding"] === "base64";
                if (!isBase64) continue;
                const maxLength = propRec["maxLength"];
                if (typeof maxLength !== "number" || !Number.isFinite(maxLength) || maxLength > maxBase64) {
                  diagnostics.push({
                    severity,
                    code: "arch-forbid-sync-heavy-media",
                    errorCode: "SC4244",
                    docsUrl: "https://supacloud.dev/errors/SC4244",
                    file: ctrl.file,
                    message:
                      rule.message
                      ?? `Architecture rule "${rule.id}": route ${route.method} ${joinRoutePaths(ctrl.path, route.path)} accepts unbounded inline base64 field "${propName}" (maxLength must be <= ${maxBase64}).`,
                    suggestion: "Upload large binaries directly to Storage (TUS / presigned URL) and pass the object path instead of inline base64 JSON.",
                  });
                }
              }
            }
          }
        }
      }
      continue;
    }

    if (rule.kind === "require-queue-governance") {
      const queueResourceNames = new Set(
        (input.graph.resources ?? []).filter((r) => r.kind === "queue").map((r) => r.name),
      );
      const resolveRole = (aspect: AspectRefNode): AspectSemanticRole | undefined =>
        aspect.role ?? BUILTIN_ASPECT_INTRINSIC_META[aspect.name]?.role;

      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;
        const modAspects = mod.aspects ?? [];

        for (const job of mod.jobs ?? []) {
          const isQueueConsumer =
            Boolean(job.queue)
            || (job.uses ?? []).some((u) => queueResourceNames.has(u.resource) && u.operations.includes("consume"));
          if (!isQueueConsumer) continue;
          const jobFile = job.file ?? mod.file;
          const jobLine = job.line ?? mod.line;

          if (rule.requireIdempotency !== false && job.idempotency !== "required") {
            diagnostics.push({
              severity,
              code: "arch-require-queue-governance",
              errorCode: "SC4245",
              docsUrl: "https://supacloud.dev/errors/SC4245",
              file: jobFile,
              line: jobLine,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": queue-consuming job "${job.name}" must declare idempotency: "required".`,
              suggestion: `Add idempotency: "required" to @Job("${job.name}") so at-least-once PGMQ retries remain safe.`,
            });
          }
          if (rule.requireTimeout !== false && (job.timeoutSec === undefined || job.timeoutSec <= 0)) {
            diagnostics.push({
              severity,
              code: "arch-require-queue-governance",
              errorCode: "SC4245",
              docsUrl: "https://supacloud.dev/errors/SC4245",
              file: jobFile,
              line: jobLine,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": queue-consuming job "${job.name}" must declare an explicit timeoutSec.`,
              suggestion: `Add timeoutSec (e.g. 60) to @Job("${job.name}") to bound worker execution time.`,
            });
          }
          if (rule.requireRoles && rule.requireRoles.length > 0) {
            const roles = new Set(
              [...modAspects, ...(job.aspects ?? [])]
                .map((a) => resolveRole(a))
                .filter((r): r is AspectSemanticRole => r !== undefined),
            );
            for (const reqRole of rule.requireRoles) {
              if (!roles.has(reqRole)) {
                diagnostics.push({
                  severity,
                  code: "arch-require-queue-governance",
                  errorCode: "SC4245",
                  docsUrl: "https://supacloud.dev/errors/SC4245",
                  file: jobFile,
                  line: jobLine,
                  message:
                    rule.message
                    ?? `Architecture rule "${rule.id}": queue-consuming job "${job.name}" must bind an aspect with role "${reqRole}".`,
                  suggestion: `Weave a static aspect declaring role: "${reqRole}" onto @Job("${job.name}") or via module fabric.`,
                });
              }
            }
          }
        }
      }
      continue;
    }

    if (rule.kind === "code-metrics") {
      if (input.codeMetricsReport) {
        diagnostics.push(
          ...lintCodeMetricsThresholds({
            graph: input.graph,
            report: input.codeMetricsReport,
            rules: [
              {
                id: rule.id,
                ...(rule.modules ? { modules: rule.modules } : {}),
                ...(rule.matchTags ? { matchTags: rule.matchTags } : {}),
                ...(rule.controllers ? { controllers: rule.controllers } : {}),
                thresholds: rule.thresholds,
                severity,
                ...(rule.message ? { message: rule.message } : {}),
              },
            ],
          }),
        );
      }
      continue;
    }

    if (rule.kind === "cannot-be-used-from") {
      const cannotMeta = COMPILER_DIAGNOSTIC_CODES["arch-cannot-be-used-from"];
      const targetMods = new Set(rule.targetModules ?? []);
      const targetTokens = new Set(rule.targetTokens ?? []);
      const forbiddenMods = new Set(rule.forbiddenModules ?? []);
      const forbiddenTags = new Set(rule.forbiddenTags ?? []);
      const forbidAllCallers = forbiddenMods.size === 0 && forbiddenTags.size === 0;
      const patternRe = rule.targetImportPattern ? new RegExp(rule.targetImportPattern) : undefined;
      const isCallerForbidden = (modName: string, tags: readonly string[]): boolean => {
        if (targetMods.has(modName)) return false;
        if (forbidAllCallers) return true;
        if (forbiddenMods.has(modName)) return true;
        return tags.some((t) => forbiddenTags.has(t));
      };

      const consumersByTarget = new Map<string, ModuleFabricAccessEdge[]>();
      for (const tMod of input.graph.modules) {
        if (!targetMods.has(tMod.name)) continue;
        consumersByTarget.set(tMod.name, collectModuleConsumers(input.graph, tMod));
      }

      for (const mod of input.graph.modules) {
        if (mod.className === "SupaCloudRootProviders") continue;
        const modTags = mod.tags ?? [];
        if (!isCallerForbidden(mod.name, modTags)) continue;

        const reportedTargetMods = new Set<string>();
        for (const [targetModName, edges] of consumersByTarget.entries()) {
          const edge = edges.find((e) => e.consumer.name === mod.name);
          if (!edge) continue;
          reportedTargetMods.add(targetModName);
          const importedNode = input.graph.modules.find((m) => m.name === targetModName);
          diagnostics.push({
            severity,
            code: "arch-cannot-be-used-from",
            errorCode: cannotMeta?.code ?? "SC4251",
            ...(cannotMeta ? { docsUrl: cannotMeta.docsUrl } : {}),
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
          const importedNode = input.graph.modules.find((m) => m.name === imp);
          diagnostics.push({
            severity,
            code: "arch-cannot-be-used-from",
            errorCode: cannotMeta?.code ?? "SC4251",
            ...(cannotMeta ? { docsUrl: cannotMeta.docsUrl } : {}),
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
          const checkForbiddenDeps = (ownerLabel: string, deps: readonly string[], file: string, line?: number): void => {
            for (const dep of deps) {
              if (!targetTokens.has(dep)) continue;
              diagnostics.push({
                severity,
                code: "arch-cannot-be-used-from",
                errorCode: cannotMeta?.code ?? "SC4251",
                ...(cannotMeta ? { docsUrl: cannotMeta.docsUrl } : {}),
                file,
                ...(line !== undefined ? { line } : {}),
                message:
                  rule.message
                  ?? `Architecture rule "${rule.id}": ${ownerLabel} in module "${mod.name}" is forbidden from injecting token "${dep}".`,
                suggestion: `Decouple ${ownerLabel} in "${mod.name}" from forbidden token "${dep}".`,
              });
            }
          };
          for (const p of mod.providers) {
            const pDeps = p.useExisting ? [...p.deps, p.useExisting] : p.deps;
            checkForbiddenDeps(`provider "${p.token}"`, pDeps, p.file, p.line);
          }
          for (const c of mod.controllers) checkForbiddenDeps(`controller "${c.className}"`, c.deps, c.file);
          const modWovenAspects: AspectRefNode[] = [
            ...(mod.aspects ?? []),
            ...mod.controllers.flatMap((c) => [...(c.aspects ?? []), ...c.routes.flatMap((r) => r.aspects ?? [])]),
            ...mod.commands.flatMap((cmd) => cmd.aspects ?? []),
            ...(mod.jobs ?? []).flatMap((job) => job.aspects ?? []),
          ];
          for (const asp of modWovenAspects) {
            if (asp.deps && asp.deps.length > 0) {
              checkForbiddenDeps(`aspect "${asp.name}"`, asp.deps, asp.file ?? mod.file, mod.line);
            }
          }
        }
        if (patternRe) {
          const candidateFiles = new Set<string>([
            mod.file.replaceAll("\\", "/"),
            ...mod.providers.map((p) => p.file.replaceAll("\\", "/")),
            ...mod.controllers.map((c) => c.file.replaceAll("\\", "/")),
            ...mod.commands.map((cmd) => (cmd.file ?? mod.file).replaceAll("\\", "/")),
            ...(mod.jobs ?? []).map((job) => (job.file ?? mod.file).replaceAll("\\", "/")),
          ]);
          for (const file of candidateFiles) {
            const content = lookupSourceContent(file);
            if (!content) continue;
            for (const imp of getSummary(file, content).imports) {
              const specifier = imp.specifier;
              if (!specifier || !patternRe.test(specifier)) continue;
              diagnostics.push({
                severity,
                code: "arch-cannot-be-used-from",
                errorCode: cannotMeta?.code ?? "SC4251",
                ...(cannotMeta ? { docsUrl: cannotMeta.docsUrl } : {}),
                file,
                line: imp.line,
                message:
                  rule.message
                  ?? `Architecture rule "${rule.id}": module "${mod.name}" is forbidden from importing "${specifier}".`,
                suggestion: `Remove the forbidden import "${specifier}" from module "${mod.name}".`,
              });
            }
          }
        }
      }
      continue;
    }

    if (rule.kind === "layer-architecture") {
      const layerMeta = COMPILER_DIAGNOSTIC_CODES["arch-layer-violation"];
      const allowSameLayer = rule.allowSameLayer !== false;
      const excludedModules = new Set(rule.excludeModules ?? []);
      const layersByModule = new Map<string, ArchitectureLayerSpec[]>();
      for (const mod of input.graph.modules) {
        if (mod.className === "SupaCloudRootProviders" || excludedModules.has(mod.name)) continue;
        const modTags = mod.tags ?? [];
        const matched = rule.layers.filter(
          (layer) =>
            (layer.modules?.includes(mod.name) ?? false)
            || (layer.matchTags?.some((t) => modTags.includes(t)) ?? false),
        );
        if (matched.length > 0) {
          layersByModule.set(mod.name, matched);
        } else if (rule.requireAllModulesLayered === true) {
          diagnostics.push({
            severity,
            code: "arch-layer-violation",
            errorCode: layerMeta?.code ?? "SC4250",
            ...(layerMeta ? { docsUrl: layerMeta.docsUrl } : {}),
            file: mod.file,
            line: mod.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": module "${mod.name}" is not assigned to any layer in [${rule.layers.map((l) => l.name).join(", ")}] (requireAllModulesLayered: true).`,
            suggestion: `Assign @Module("${mod.name}") to one of [${rule.layers.map((l) => l.name).join(", ")}] via modules or matchTags, or explicitly list "${mod.name}" in excludeModules.`,
          });
        }
      }

      const outboundByConsumer = new Map<string, ModuleFabricAccessEdge[]>();
      for (const targetMod of input.graph.modules) {
        for (const edge of collectModuleConsumers(input.graph, targetMod)) {
          const list = outboundByConsumer.get(edge.consumer.name) ?? [];
          list.push(edge);
          outboundByConsumer.set(edge.consumer.name, list);
        }
      }

      const describeLayerEdge = (edge: ModuleFabricAccessEdge): string => {
        switch (edge.kind) {
          case "direct-import":
            return "direct @Module import";
          case "re-exported-module":
            return `re-exported module chain ${edge.chain.join(" -> ")}`;
          case "re-exported-provider":
            return `re-exported provider "${edge.token}"`;
          case "root-provider":
            return `providedIn: "root" provider "${edge.token}"`;
          case "transitive-import":
            return `transitive import chain ${edge.chain.join(" -> ")}`;
        }
      };

      for (const mod of input.graph.modules) {
        const fromLayers = layersByModule.get(mod.name);
        if (!fromLayers || fromLayers.length === 0) continue;
        const allowedTargetLayers = new Set<string>();
        for (const fl of fromLayers) {
          if (allowSameLayer) allowedTargetLayers.add(fl.name);
          for (const depLayer of fl.mayDependOnLayers ?? []) {
            allowedTargetLayers.add(depLayer);
          }
        }
        const seenTargets = new Set<string>();
        for (const edge of outboundByConsumer.get(mod.name) ?? []) {
          const target = edge.target;
          if (target.className === "SupaCloudRootProviders" || target.name === mod.name) continue;
          const targetLayers = layersByModule.get(target.name);
          if (!targetLayers || targetLayers.length === 0) continue;
          const permitted = targetLayers.some((tl) => allowedTargetLayers.has(tl.name));
          if (permitted) continue;
          const dedupKey = `${target.name}::${edge.kind}`;
          if (seenTargets.has(dedupKey)) continue;
          seenTargets.add(dedupKey);
          const fromLayerLabel = fromLayers.map((l) => l.name).join("/");
          const toLayerLabel = targetLayers.map((l) => l.name).join("/");
          diagnostics.push({
            severity,
            code: "arch-layer-violation",
            errorCode: layerMeta?.code ?? "SC4250",
            ...(layerMeta ? { docsUrl: layerMeta.docsUrl } : {}),
            file: mod.file,
            line: mod.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": layer "${fromLayerLabel}" module "${mod.name}" cannot depend on layer "${toLayerLabel}" module "${target.name}" (${describeLayerEdge(edge)}; allowed layers: [${[...allowedTargetLayers].join(", ") || "none"}]).`,
            suggestion: `Invert the dependency from "${mod.name}" (${fromLayerLabel}) to "${target.name}" (${toLayerLabel}) via an interface/port in an allowed layer, or remove the import.`,
            ...(edge.kind === "direct-import"
              ? {
                  fix: {
                    type: "remove_module_import" as const,
                    targetFile: mod.file,
                    targetModule: mod.name,
                    importedModule: target.name,
                    importedSymbol: target.className,
                  },
                }
              : {}),
          });
        }
      }
      continue;
    }

    if (rule.kind === "implement-contract") {
      const implMeta = COMPILER_DIAGNOSTIC_CODES["arch-implement-contract"];
      const classRe = rule.classNamePattern ? new RegExp(rule.classNamePattern) : undefined;
      const verifyClassHeritage = (
        ownerKind: "controller" | "command" | "job" | "provider",
        className: string,
        moduleName: string,
        actualImplements: readonly string[] | undefined,
        actualExtends: readonly string[] | undefined,
        file: string,
        line?: number,
      ): void => {
        if (classRe && !classRe.test(className)) return;
        const implSet = new Set(actualImplements ?? []);
        const extSet = new Set(actualExtends ?? []);
        for (const reqIface of rule.requireImplements ?? []) {
          if (!implSet.has(reqIface)) {
            diagnostics.push({
              severity,
              code: "arch-implement-contract",
              errorCode: implMeta?.code ?? "SC4252",
              ...(implMeta ? { docsUrl: implMeta.docsUrl } : {}),
              file,
              ...(line !== undefined ? { line } : {}),
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": ${ownerKind} class "${className}" in module "${moduleName}" must implement interface "${reqIface}".`,
              suggestion: `Add \`implements ${reqIface}\` to ${ownerKind} class "${className}" (or satisfy it via a base class / super-interface).`,
            });
          }
        }
        if (rule.requireExtends && rule.requireExtends.length > 0) {
          const extendsSatisfied = rule.requireExtends.some((reqBase) => extSet.has(reqBase));
          if (!extendsSatisfied) {
            diagnostics.push({
              severity,
              code: "arch-implement-contract",
              errorCode: implMeta?.code ?? "SC4252",
              ...(implMeta ? { docsUrl: implMeta.docsUrl } : {}),
              file,
              ...(line !== undefined ? { line } : {}),
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": ${ownerKind} class "${className}" in module "${moduleName}" must extend ${rule.requireExtends.length === 1 ? `"${rule.requireExtends[0]}"` : `one of [${rule.requireExtends.join(", ")}]`}.`,
              suggestion: `Extend ${rule.requireExtends.join(" or ")} on ${ownerKind} class "${className}".`,
            });
          }
        }
      };

      for (const mod of input.graph.modules) {
        if (mod.className === "SupaCloudRootProviders") continue;
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;

        if (rule.target === "controller") {
          for (const ctrl of mod.controllers) {
            if (rule.controllers && rule.controllers.length > 0 && !rule.controllers.includes(ctrl.className)) continue;
            verifyClassHeritage("controller", ctrl.className, mod.name, ctrl.implements, ctrl.extendsClasses, ctrl.file);
          }
        } else if (rule.target === "command") {
          for (const cmd of mod.commands) {
            verifyClassHeritage("command", cmd.className, mod.name, cmd.implements, cmd.extendsClasses, cmd.file ?? mod.file, cmd.line ?? mod.line);
          }
        } else if (rule.target === "job") {
          for (const job of mod.jobs ?? []) {
            verifyClassHeritage("job", job.className, mod.name, job.implements, job.extendsClasses, job.file ?? mod.file, job.line ?? mod.line);
          }
        } else if (rule.target === "provider") {
          const cmdAndJobClasses = new Set<string>([
            ...mod.commands.map((c) => c.className),
            ...(mod.jobs ?? []).map((j) => j.className),
          ]);
          for (const p of mod.providers) {
            if (p.kind !== "class") continue;
            const clsName = p.useClass ?? p.token;
            if (cmdAndJobClasses.has(clsName)) continue;
            verifyClassHeritage("provider", clsName, mod.name, p.implements, p.extendsClasses, p.file, p.line);
          }
        }
      }
      continue;
    }

    if (rule.kind === "forbid-legacy-aot-packages") {
      const legacyMeta = COMPILER_DIAGNOSTIC_CODES["arch-forbid-legacy-aot-package"];
      const allowModules = new Set(rule.allowModules ?? []);
      const allowPackages = new Set(rule.allowPackages ?? []);
      const resolveSource = (filePath: string): string | undefined => {
        const normalized = filePath.replaceAll("\\", "/");
        return sourceByFile.get(normalized)
          ?? [...sourceByFile.entries()].find(([k]) => k.endsWith(`/${normalized}`) || normalized.endsWith(`/${k}`))?.[1];
      };
      const seenFiles = new Set<string>();
      for (const mod of input.graph.modules) {
        if (mod.className === "SupaCloudRootProviders") continue;
        if (allowModules.has(mod.name)) continue;
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;

        const candidateFiles = new Set<string>();
        if (rule.controllers && rule.controllers.length > 0) {
          for (const ctrl of mod.controllers) {
            if (rule.controllers.includes(ctrl.className)) candidateFiles.add(ctrl.file);
          }
        } else {
          candidateFiles.add(mod.file);
          for (const p of mod.providers) candidateFiles.add(p.file);
          for (const ctrl of mod.controllers) candidateFiles.add(ctrl.file);
          for (const cmd of mod.commands) candidateFiles.add(cmd.file ?? mod.file);
          for (const job of mod.jobs ?? []) candidateFiles.add(job.file ?? mod.file);
        }

        for (const file of candidateFiles) {
          const normalized = file.replaceAll("\\", "/");
          if (seenFiles.has(normalized)) continue;
          const content = resolveSource(normalized);
          if (content === undefined) continue;
          seenFiles.add(normalized);
          const violations = scanLegacyAotPackageAndCjsViolations({
            file,
            content,
            allowPackages,
            ...(rule.extraPackages !== undefined ? { extraPackages: rule.extraPackages } : {}),
            ...(rule.forbidCjsSyntax !== undefined ? { forbidCjsSyntax: rule.forbidCjsSyntax } : {}),
          });
          for (const violation of violations) {
            diagnostics.push({
              severity,
              code: "arch-forbid-legacy-aot-package",
              errorCode: legacyMeta?.code ?? "SC4253",
              ...(legacyMeta ? { docsUrl: legacyMeta.docsUrl } : {}),
              file: violation.file,
              line: violation.line,
              message: rule.message ?? `Architecture rule "${rule.id}": ${violation.message}`,
              suggestion: violation.suggestion,
              ...(violation.autofix
                ? {
                    fix: {
                      type: "replace_legacy_aot_import" as const,
                      targetFile: violation.file,
                      line: violation.line,
                      specifier: violation.autofix.specifier,
                      autofixKind: violation.autofix.kind,
                      ...(violation.autofix.localIdentifier !== undefined
                        ? { localIdentifier: violation.autofix.localIdentifier }
                        : {}),
                    },
                  }
                : {}),
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "require-monomorphic-aot-shapes") {
      const shapeMeta = COMPILER_DIAGNOSTIC_CODES["aot-polymorphic-object-shape"];
      const resolveSource = (filePath: string): string | undefined => {
        const normalized = filePath.replaceAll("\\", "/");
        return sourceByFile.get(normalized)
          ?? [...sourceByFile.entries()].find(([k]) => k.endsWith(`/${normalized}`) || normalized.endsWith(`/${k}`))?.[1];
      };
      const seenFiles = new Set<string>();
      for (const mod of input.graph.modules) {
        if (mod.className === "SupaCloudRootProviders") continue;
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;

        const candidateFiles = new Set<string>();
        if (rule.controllers && rule.controllers.length > 0) {
          for (const ctrl of mod.controllers) {
            if (rule.controllers.includes(ctrl.className)) candidateFiles.add(ctrl.file);
          }
        } else {
          candidateFiles.add(mod.file);
          for (const p of mod.providers) candidateFiles.add(p.file);
          for (const ctrl of mod.controllers) candidateFiles.add(ctrl.file);
          for (const cmd of mod.commands) candidateFiles.add(cmd.file ?? mod.file);
          for (const job of mod.jobs ?? []) candidateFiles.add(job.file ?? mod.file);
        }

        for (const file of candidateFiles) {
          const normalized = file.replaceAll("\\", "/");
          if (seenFiles.has(normalized)) continue;
          const content = resolveSource(normalized);
          if (content === undefined) continue;
          seenFiles.add(normalized);
          const violations = scanMonomorphicShapeViolations({
            file,
            content,
            ...(rule.checkDeleteOperator !== undefined ? { checkDeleteOperator: rule.checkDeleteOperator } : {}),
            ...(rule.checkReturnFieldOrder !== undefined ? { checkReturnFieldOrder: rule.checkReturnFieldOrder } : {}),
          });
          for (const violation of violations) {
            diagnostics.push({
              severity,
              code: "aot-polymorphic-object-shape",
              errorCode: shapeMeta?.code ?? "SC4254",
              ...(shapeMeta ? { docsUrl: shapeMeta.docsUrl } : {}),
              file: violation.file,
              line: violation.line,
              message: rule.message ?? `Architecture rule "${rule.id}": ${violation.message}`,
              suggestion: violation.suggestion,
              ...(violation.kind === "divergent-return-shape"
                && violation.pureValues === true
                && violation.canonicalKeys
                ? {
                    fix: {
                      type: "canonicalize_object_shape" as const,
                      targetFile: violation.file,
                      line: violation.line,
                      canonicalKeys: [...violation.canonicalKeys],
                    },
                  }
                : {}),
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "syntax-pattern") {
      diagnostics.push(...lintSyntaxPatternArchitectureRule({
        graph: input.graph,
        rule,
        lookupSourceContent,
        allSourceFiles: input.sourceFiles ?? [],
      }));
      continue;
    }
  }

  return diagnostics;
}

export const DEFAULT_ANTI_SPAGHETTI_RULES: readonly ArchitectureRule[] = [
  { id: "no-controller-write-sql", kind: "forbid-controller-write-sql", severity: "error" },
  { id: "no-shared-business-io", kind: "forbid-shared-business-io", severity: "error" },
  { id: "no-client-write-bypass", kind: "forbid-client-write-bypass", severity: "error" },
  { id: "no-unowned-src-files", kind: "forbid-unowned-src-files", severity: "error" },
  { id: "no-cross-feature-table-write", kind: "forbid-cross-feature-table-write", severity: "warn" },
  { id: "no-cross-feature-deep-import", kind: "forbid-cross-feature-deep-import", severity: "error" },
  { id: "no-unguarded-mutation-route", kind: "forbid-unguarded-mutation-route", severity: "warn" },
];

/** Returns built-in anti-spaghetti architecture rules tuned for a progressive governance profile. */
export function antiSpaghettiRulesForGovernance(profile: GovernanceProfileName): ArchitectureRule[] {
  if (profile === "starter") {
    return [
      { id: "no-controller-write-sql", kind: "forbid-controller-write-sql", severity: "error" },
      { id: "no-shared-business-io", kind: "forbid-shared-business-io", severity: "error" },
      { id: "no-client-write-bypass", kind: "forbid-client-write-bypass", severity: "error" },
      { id: "no-unowned-src-files", kind: "forbid-unowned-src-files", severity: "warn" },
      { id: "no-cross-feature-deep-import", kind: "forbid-cross-feature-deep-import", severity: "warn" },
      { id: "no-unguarded-mutation-route", kind: "forbid-unguarded-mutation-route", severity: "warn" },
    ];
  }
  if (profile === "enterprise") {
    return [
      { id: "no-controller-write-sql", kind: "forbid-controller-write-sql", severity: "error" },
      { id: "no-shared-business-io", kind: "forbid-shared-business-io", severity: "error" },
      { id: "no-client-write-bypass", kind: "forbid-client-write-bypass", severity: "error" },
      { id: "no-unowned-src-files", kind: "forbid-unowned-src-files", severity: "error" },
      { id: "no-cross-feature-table-write", kind: "forbid-cross-feature-table-write", severity: "error" },
      { id: "no-cross-feature-deep-import", kind: "forbid-cross-feature-deep-import", severity: "error" },
      { id: "no-unguarded-mutation-route", kind: "forbid-unguarded-mutation-route", severity: "error" },
      {
        id: "require-command-governance",
        kind: "require-command-governance",
        requirePermission: true,
        requireAudit: true,
        requireIdempotency: true,
        severity: "error",
      },
    ];
  }
  return DEFAULT_ANTI_SPAGHETTI_RULES.map((rule) => ({ ...rule }));
}

function isClientFile(filePath: string, patterns: readonly RegExp[]): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return patterns.some((re) => re.test(normalized));
}

/**
 * Compile-time contract verification for declared environment variables & secrets:
 * - `SC4210` warn on undeclared env reads
 * - `SC4211` error when required env keys are missing in `providedEnv`
 * - `SC4212` error when provided values violate `enum` or `pattern`
 * - `SC4213` error when a `secret: true` env var is read from client/browser code
 */
export function lintEnvContract(input: {
  readonly envSchema: EnvSchemaConfig;
  readonly sourceFiles: readonly SourceTextFile[];
  readonly providedEnv?: Readonly<Record<string, string | undefined>>;
  readonly clientPathPatterns?: readonly RegExp[];
  readonly viteEnvDtsFiles?: readonly SourceTextFile[];
  readonly allowedClientEnvFiles?: readonly string[];
}): Diagnostic[] {
  primeRustAstBatchSync(input.sourceFiles, { archSummary: true });
  const diagnostics: Diagnostic[] = [];
  const clientPatterns = input.clientPathPatterns ?? [/(?:^|\/)(?:web|client|browser|frontend)\//i, /\.client\.(?:ts|js)$/i, /\.(?:tsx|vue|svelte)$/i];

  for (const source of input.sourceFiles) {
    const summary = analyzeArchSourceFile(source.file, source.content);
    for (const envRead of summary.envReads) {
      const envName = envRead.name;
      const line = envRead.line;
      const rule = input.envSchema[envName];
      if (!rule) {
        diagnostics.push({
          severity: "warn",
          code: "env-undeclared-variable",
          errorCode: "SC4210",
          file: source.file,
          line,
          message: `Environment variable "${envName}" is accessed but not declared in supacloud.config envSchema.`,
          suggestion: `Declare "${envName}" under envSchema in supacloud.config.ts.`,
        });
        continue;
      }
      if (rule.secret && isClientFile(source.file, clientPatterns)) {
        diagnostics.push({
          severity: "error",
          code: "env-secret-in-client",
          errorCode: "SC4213",
          file: source.file,
          line,
          message: `Secret environment variable "${envName}" must never be referenced in browser/client code (${source.file}).`,
          suggestion: `Move access to a server Command, Query, or Edge Function runtime.`,
        });
      }
    }
  }

  diagnostics.push(...checkClientEnvConsistency({
    envSchema: input.envSchema,
    sourceFiles: input.sourceFiles,
    ...(input.clientPathPatterns ? { clientPathPatterns: input.clientPathPatterns } : {}),
    ...(input.viteEnvDtsFiles ? { viteEnvDtsFiles: input.viteEnvDtsFiles } : {}),
    ...(input.allowedClientEnvFiles ? { allowedClientEnvFiles: input.allowedClientEnvFiles } : {}),
  }));

  if (input.providedEnv) {
    for (const [name, rule] of Object.entries(input.envSchema)) {
      const val = input.providedEnv[name];
      if (rule.required && (val === undefined || val === "")) {
        diagnostics.push({
          severity: "error",
          code: "env-missing-required",
          errorCode: "SC4211",
          message: `Required environment variable "${name}" is missing from target environment bindings.`,
        });
        continue;
      }
      if (val !== undefined && val !== "") {
        if (rule.enum && rule.enum.length > 0 && !rule.enum.includes(val)) {
          diagnostics.push({
            severity: "error",
            code: "env-invalid-enum",
            errorCode: "SC4212",
            message: `Environment variable "${name}" value must be one of: ${rule.enum.join(", ")}.`,
          });
        }
        if (rule.pattern) {
          const re = new RegExp(rule.pattern);
          if (!re.test(val)) {
            diagnostics.push({
              severity: "error",
              code: "env-invalid-pattern",
              errorCode: "SC4212",
              message: `Environment variable "${name}" fails required pattern ${rule.pattern}.`,
            });
          }
        }
      }
    }
  }

  return diagnostics;
}
