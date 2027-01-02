import { existsSync } from "node:fs";
import { dirname, relative, resolve as resolvePath, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import type {
  ApplicationGraph,
  AspectEligibilityConfig,
  AspectPolicyTarget,
  AspectRefNode,
  AspectSemanticRole,
  AspectSkipNode,
  AspectTargetContractConfig,
  CachedFileImportsEntry,
  CachedModuleEntry,
  CodeMetricsThresholdsConfig,
  CommandNode,
  CommandBranchNode,
  ControllerFabricNode,
  ControllerFabricVerifyNode,
  ControllerFabricWeaveNode,
  ControllerNode,
  DependencyGraphCache,
  DependencyOptions,
  Diagnostic,
  DiagnosticSuppressionNode,
  EffectErrorMappingNode,
  EffectCompilerOptions,
  EffectRouteNode,
  FeatureDatabaseSourceNode,
  FeaturePersistenceNode,
  HandlerParamNode,
  FunctionalInjectNode,
  FeatureSpecNode,
  FeatureTransitionNode,
  InfraResourceKind,
  InfraResourceNode,
  InternalVisibilityContract,
  InfraResourceOperation,
  InfraResourceUseRef,
  JobIdempotency,
  JobMode,
  JobNode,
  JobScheduleNode,
  JobSchemaKind,
  ModuleNode,
  ProviderNode,
  QueryNode,
  RebacOperationContractNode,
  ResourceUseNode,
  RouteAuth,
  RouteNode,
  RouteReturnProvenanceNode,
  Scope,
  StaticAspectJsonValue,
  StaticAspectRefSpec,
  TokenKind,
} from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";
import { apiOrigin } from "./api-source";
import {
  BUILTIN_ASPECT_FACTORY_NAMES,
  BUILTIN_ASPECT_INTRINSIC_META,
  extractStaticAspectJsonLiteral,
  extractStaticAspectMetadataFromDeclarationOrExpression,
  extractStaticAspectMetadataFromExpression,
  isStaticAspectBuilderCall,
  isStaticAspectFactoryBuilderCall,
} from "./aspect-metadata-ast";
import { extractStaticSchemaFromDeclaration, routeSchemaGraphKey } from "./route-schema-aot";
import { parseSyntaxPatternsAst } from "./syntax-pattern-governance";

export const DEFAULT_INCLUDE = ["**/*.module.ts", "**/*.ts"];
export const ROUTE_DECORATORS: Record<string, RouteNode["method"]> = {
  Get: "GET",
  Sse: "GET",
  Ndjson: "GET",
  Post: "POST",
  Put: "PUT",
  Patch: "PATCH",
  Delete: "DELETE",
  Head: "HEAD",
  Options: "OPTIONS",
};
export const SCOPES: Scope[] = ["application", "request", "job"];
export const JOB_MODES = ["task", "workflow"] as const satisfies readonly JobMode[];
export const JOB_IDEMPOTENCY = ["required", "none"] as const satisfies readonly JobIdempotency[];
export const JOB_TIMEOUT_MAX_SEC = 900;
export const JOB_TASK_MAX_ATTEMPTS = 10;
export const JOB_WORKFLOW_MAX_ATTEMPTS = 100;

export const INFRA_RESOURCE_KINDS: readonly InfraResourceKind[] = ["database", "bucket", "queue", "config", "secret"];
export const INFRA_RESOURCE_OPERATIONS: readonly InfraResourceOperation[] = ["read", "write", "publish", "consume"];

export function isInfraResourceKind(value: string): value is InfraResourceKind {
  return INFRA_RESOURCE_KINDS.some((kind) => kind === value);
}

export function isInfraResourceOperation(value: string): value is InfraResourceOperation {
  return INFRA_RESOURCE_OPERATIONS.some((operation) => operation === value);
}

export const RESPONSE_STATUS_SELECTOR = /^[1-5]\d{2}$/;
export const RESPONSE_STATUS_FAMILY_SELECTOR = /^[1-5](?:xx|XX)$/;

export function isRouteResponseSelector(value: string): boolean {
  return value === "default"
    || RESPONSE_STATUS_SELECTOR.test(value)
    || RESPONSE_STATUS_FAMILY_SELECTOR.test(value);
}

export function canonicalRouteResponseSelector(value: string): string {
  return RESPONSE_STATUS_FAMILY_SELECTOR.test(value) ? value.toUpperCase() : value;
}

export function isScope(value: string): value is Scope {
  return SCOPES.some((scope) => scope === value);
}

export function withDiagnosticMetadata(diagnostic: Diagnostic): Diagnostic {
  const metadata = COMPILER_DIAGNOSTIC_CODES[diagnostic.code];
  return metadata
    ? { ...diagnostic, errorCode: metadata.code, docsUrl: metadata.docsUrl }
    : diagnostic;
}

export interface TokenInfo {
  /** Variable name, e.g. CASE_REPOSITORY. */
  name: string;
  /** InjectionToken string name, e.g. "supacloud.case-repository". */
  stringName?: string;
  scope?: Scope;
  providedIn?: "root";
  hasFactory?: boolean;
  file: string;
  line?: number;
}

export type AstNode = ts.Node;
export type CallExpression = ts.CallExpression;
export type ClassDeclaration = ts.ClassDeclaration;
export type Decorator = ts.Decorator;
export type Expression = ts.Expression;
export type Identifier = ts.Identifier;
export type ObjectLiteralExpression = ts.ObjectLiteralExpression;
export type ParameterDeclaration = ts.ParameterDeclaration;
export type SourceFile = ts.SourceFile;
export type TsSymbol = ts.Symbol;
export type VariableDeclaration = ts.VariableDeclaration;

export interface ClassInfo {
  name: string;
  decl: ClassDeclaration;
  file: string;
}

/** Analysis context: project-wide symbol index + diagnostics collection. */
export interface AnalysisContext {
  rootDir: string;
  program: ts.Program;
  checker: ts.TypeChecker;
  tokensByName: Map<string, TokenInfo>;
  classesByName: Map<string, ClassInfo>;
  variablesByName: Map<string, VariableDeclaration>;
  moduleHandlerFiles: Map<string, string[]>;
  /** Declared infrastructure resources keyed by declaration identity. */
  infraResources: Map<ClassDeclaration, InfraResourceNode>;
  /** Logical resource name -> actual declaration, for duplicate detection and lookups. */
  infraResourceClasses: Map<string, ClassDeclaration>;
  /** Statically extracted JSON Schema / TypeBox route contracts (`${importPath}:${symbol}`). */
  routeSchemas: Map<string, Record<string, unknown>>;
  /** Skip classification for non-compiled route/job schema symbols (`${importPath}:${symbol}`). */
  routeSchemaSkips: Map<string, string>;
  /** Statically extracted handler return-type provenance for catalog auto-promotion. */
  routeReturnProvenance: Map<string, RouteReturnProvenanceNode>;
  /** Deduplicates AST schema extraction across routes sharing a symbol. */
  routeSchemaAttempted: Set<string>;
  diagnostics: Diagnostic[];
  effectOptions: RequiredEffectCompilerOptions;
}

export interface RequiredEffectCompilerOptions {
  requireTaggedErrorTypes: boolean;
  requireExactDependencyTypes: boolean;
  requireTimeoutForDependencies: boolean;
  forbidDirectRuntimeExecution: boolean;
  forbidDirectThrows: boolean;
  requireRetryPolicy: boolean;
}

export const DEFAULT_EFFECT_ANALYSIS_OPTIONS: RequiredEffectCompilerOptions = {
  requireTaggedErrorTypes: true,
  requireExactDependencyTypes: true,
  requireTimeoutForDependencies: true,
  forbidDirectRuntimeExecution: true,
  forbidDirectThrows: true,
  requireRetryPolicy: true,
};

export function nodeText(node: ts.Node): string {
  return node.getText(node.getSourceFile());
}

export function lineOf(node: ts.Node): number {
  const sourceFile = node.getSourceFile();
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

export function variableName(decl: ts.VariableDeclaration): string {
  return ts.isIdentifier(decl.name) ? decl.name.text : nodeText(decl.name);
}

export function propertyName(name: ts.PropertyName | ts.BindingName): string {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return nodeText(name);
}

export function parameterName(param: ts.ParameterDeclaration): string {
  return ts.isIdentifier(param.name) ? param.name.text : nodeText(param.name);
}

export function decoratorsOf(node: ts.Node): readonly ts.Decorator[] {
  return ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
}

export function decoratorArguments(dec: ts.Decorator): readonly ts.Expression[] {
  return ts.isCallExpression(dec.expression) ? dec.expression.arguments : [];
}

export function hasMethod(cls: ts.ClassDeclaration, name: string): boolean {
  return cls.members.some((member) =>
    (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) &&
    member.name !== undefined &&
    propertyName(member.name) === name,
  );
}

export function hasDestroyHook(cls: ts.ClassDeclaration): boolean {
  return hasMethod(cls, "onDestroy") || hasMethod(cls, "ngOnDestroy");
}

export function hasInitHook(cls: ts.ClassDeclaration): boolean {
  return hasMethod(cls, "onInit");
}

export function descendantsOfKind<T extends ts.Node>(
  root: ts.Node,
  predicate: (node: ts.Node) => node is T,
): T[] {
  const result: T[] = [];
  const visit = (node: ts.Node): void => {
    if (predicate(node)) result.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return result;
}


export function isProjectSourcePath(fileName: string, rootDir: string): boolean {
  const normalized = fileName.replace(/\\/g, "/");
  const root = rootDir.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized === root || normalized.startsWith(`${root}/`);
}

export function commandModeProp(
  object: ObjectLiteralExpression,
  name: string,
): "required" | "none" | undefined {
  const value = stringLiteralProp(object, name);
  return value === "required" || value === "none" ? value : undefined;
}

export function checkedCommandMode(
  object: ObjectLiteralExpression,
  property: "transaction" | "idempotency",
  ctx: AnalysisContext,
  command: string,
): "required" | "none" | undefined {
  const expression = getProp(object, property);
  const value = commandModeProp(object, property);
  if (expression && value === undefined) {
    const file = sourcePath(ctx.rootDir, expression.getSourceFile().fileName);
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-command-mode",
      errorCode: "SC4012",
      docsUrl: "https://supacloud.dev/errors/SC4012",
      message: `${command}.${property} must be the explicit literal "required" or "none"; invalid governance cannot be disabled silently.`,
      file,
      line: lineOf(expression),
      suggestion: `Choose the intended ${property} policy explicitly; use set_command_mode with value "required" or "none".`,
      fix: {
        type: "set_command_mode",
        targetFile: file,
        command,
        property,
        expectedExpression: nodeText(expression),
      },
    });
  }
  return value;
}


export async function parseJobOptions(
  meta: ObjectLiteralExpression,
  owner: string,
  ctx: AnalysisContext,
): Promise<Partial<Pick<JobNode, "input" | "output" | "schemaKinds" | "schemaImports" | "mode" | "timeoutSec" | "maxAttempts" | "idempotency" | "queue">>> {
  const result: Partial<Pick<JobNode, "input" | "output" | "schemaKinds" | "schemaImports" | "mode" | "timeoutSec" | "maxAttempts" | "idempotency" | "queue">> = {};
  const mode = parseJobEnum(meta, "mode", JOB_MODES, owner, ctx, "invalid-job-mode", "SC4018");
  const effectiveMode = mode ?? "task";
  if (mode !== undefined) result.mode = mode;

  const timeoutSec = parseJobInteger(
    meta,
    "timeoutSec",
    1,
    JOB_TIMEOUT_MAX_SEC,
    owner,
    ctx,
    "invalid-job-timeout",
    "SC4015",
  );
  if (timeoutSec !== undefined) result.timeoutSec = timeoutSec;

  const maxAttempts = parseJobInteger(
    meta,
    "maxAttempts",
    1,
    effectiveMode === "workflow" ? JOB_WORKFLOW_MAX_ATTEMPTS : JOB_TASK_MAX_ATTEMPTS,
    owner,
    ctx,
    "invalid-job-attempts",
    "SC4016",
  );
  if (maxAttempts !== undefined) result.maxAttempts = maxAttempts;

  const idempotency = parseJobEnum(
    meta,
    "idempotency",
    JOB_IDEMPOTENCY,
    owner,
    ctx,
    "invalid-job-idempotency",
    "SC4017",
  );
  if (idempotency !== undefined) result.idempotency = idempotency;

  const queueExpr = getProp(meta, "queue");
  if (queueExpr) {
    const queueName = stringLiteralProp(meta, "queue")?.trim();
    if (!queueName) {
      jobOptionError(
        ctx,
        "invalid-job-mode",
        `${owner} 的 queue 必须是非空静态字符串字面量`,
        queueExpr,
        "SC4018",
      );
    } else {
      result.queue = queueName;
    }
  }

  const schemaImports: Record<string, string> = {};
  const schemaKinds: Partial<Record<"input" | "output", JobSchemaKind>> = {};
  for (const field of ["input", "output"] as const) {
    const expression = getProp(meta, field);
    if (!expression) continue;
    if (!ts.isIdentifier(expression)) {
      jobOptionError(
        ctx,
        "invalid-job-schema",
        `${owner} 的 ${field} schema 必须是可静态解析的标识符引用，不能使用内联调用或动态表达式`,
        expression,
        "SC4019",
        `将 schema 提取为命名导出，例如 ${field}: ${field === "input" ? "JobInput" : "JobOutput"}。`,
      );
      continue;
    }
    const declaration = (await resolveDeclaration(expression, ctx))[0];
    const importPath = (await importPathOf(expression, ctx));
    if (!declaration || !importPath) {
      jobOptionError(
        ctx,
        "invalid-job-schema",
        `${owner} 的 ${field} schema '${expression.text}' 无法解析为项目内静态引用`,
        expression,
        "SC4019",
        "确保 schema 是当前项目中可导入的命名变量。",
      );
      continue;
    }
    result[field] = expression.text;
    schemaImports[expression.text] = importPath;
    const kind = (await jobSchemaKind(expression, declaration, ctx));
    schemaKinds[field] = kind;
    if (kind === "opaque") {
      ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, expression.text), "opaque");
    } else {
      await recordStaticRouteSchema(importPath, expression.text, declaration, ctx);
    }
  }
  if (Object.keys(schemaImports).length > 0) result.schemaImports = schemaImports;
  if (Object.keys(schemaKinds).length > 0) result.schemaKinds = schemaKinds;
  return result;
}

export async function parseCommandSchemaOptions(
  meta: ObjectLiteralExpression,
  owner: string,
  ctx: AnalysisContext,
): Promise<Partial<Pick<CommandNode, "input" | "output" | "schemaImports">>> {
  const result: Partial<Pick<CommandNode, "input" | "output" | "schemaImports">> = {};
  const schemaImports: Record<string, string> = {};
  for (const field of ["input", "output"] as const) {
    const expression = getProp(meta, field);
    if (!expression || !ts.isIdentifier(expression)) continue;
    const declaration = (await resolveDeclaration(expression, ctx))[0];
    const importPath = await importPathOf(expression, ctx);
    if (!declaration || !importPath) {
      void owner;
      continue;
    }
    result[field] = expression.text;
    schemaImports[expression.text] = importPath;
    const kind = await jobSchemaKind(expression, declaration, ctx);
    if (kind === "opaque") {
      ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, expression.text), "opaque");
    } else {
      await recordStaticRouteSchema(importPath, expression.text, declaration, ctx);
    }
  }
  if (Object.keys(schemaImports).length > 0) result.schemaImports = schemaImports;
  return result;
}

export function parseJobEnum<T extends string>(
  meta: ObjectLiteralExpression,
  field: string,
  allowed: readonly T[],
  owner: string,
  ctx: AnalysisContext,
  code: string,
  errorCode: string,
): T | undefined {
  const expression = getProp(meta, field);
  if (!expression) return undefined;
  if (!ts.isStringLiteral(expression) || !allowed.includes(expression.text as T)) {
    jobOptionError(
      ctx,
      code,
      `${owner} 的 ${field} 必须是 ${allowed.map((value) => JSON.stringify(value)).join(" 或 ")} 字符串字面量`,
      expression,
      errorCode,
    );
    return undefined;
  }
  return expression.text as T;
}

export function parseJobInteger(
  meta: ObjectLiteralExpression,
  field: string,
  min: number,
  max: number,
  owner: string,
  ctx: AnalysisContext,
  code: string,
  errorCode: string,
): number | undefined {
  const expression = getProp(meta, field);
  if (!expression) return undefined;
  const value = ts.isNumericLiteral(expression) ? Number(expression.text) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    jobOptionError(
      ctx,
      code,
      `${owner} 的 ${field} 必须是 ${min} 到 ${max} 之间的安全整数`,
      expression,
      errorCode,
    );
    return undefined;
  }
  return value;
}

export function jobOptionError(
  ctx: AnalysisContext,
  code: string,
  message: string,
  node: ts.Node,
  errorCode: string,
  suggestion?: string,
): void {
  ctx.diagnostics.push({
    severity: "error",
    code,
    message,
    file: sourcePath(ctx.rootDir, node.getSourceFile().fileName),
    line: lineOf(node),
    ...(suggestion === undefined ? {} : { suggestion }),
    errorCode,
    docsUrl: `https://supacloud.dev/errors/${errorCode}`,
  });
}

export async function jobSchemaKind(
  identifier: Identifier,
  declaration: ts.Declaration,
  ctx: AnalysisContext,
): Promise<JobSchemaKind> {
  return (await isOpaqueSchema(identifier, declaration, ctx)) ? "opaque" : "declared";
}

export async function recordStaticRouteSchema(
  importPath: string | undefined,
  symbol: string,
  declaration: ts.Declaration | undefined,
  ctx: AnalysisContext,
): Promise<void> {
  const key = routeSchemaGraphKey(importPath, symbol);
  if (ctx.routeSchemaAttempted.has(key)) return;
  ctx.routeSchemaAttempted.add(key);
  if (!declaration) {
    ctx.routeSchemaSkips.set(key, "unresolved-reference");
    return;
  }
  const extracted = await extractStaticSchemaFromDeclaration(
    declaration,
    async (identifier) => (await resolveDeclaration(identifier, ctx))[0],
  );
  if (extracted.kind === "resolved") {
    ctx.routeSchemas.set(key, extracted.schema as Record<string, unknown>);
  } else {
    ctx.routeSchemaSkips.set(key, extracted.reason);
  }
}

export function collectModuleSchemaKeys(module: ModuleNode): string[] {
  const keys: string[] = [];
  for (const controller of module.controllers) {
    for (const route of controller.routes) {
      for (const field of ["body", "params", "query", "headers", "cookie", "ndjson"] as const) {
        const symbol = route[field];
        if (!symbol) continue;
        keys.push(routeSchemaGraphKey(controller.schemaImports?.[symbol], symbol));
      }
      for (const symbol of Object.values(route.responses ?? {})) {
        keys.push(routeSchemaGraphKey(controller.schemaImports?.[symbol], symbol));
      }
      if (typeof route.sse === "string") {
        keys.push(routeSchemaGraphKey(controller.schemaImports?.[route.sse], route.sse));
      } else if (route.sse) {
        for (const symbol of Object.values(route.sse)) {
          keys.push(routeSchemaGraphKey(controller.schemaImports?.[symbol], symbol));
        }
      }
    }
  }
  for (const job of module.jobs ?? []) {
    for (const field of ["input", "output"] as const) {
      const symbol = job[field];
      if (!symbol) continue;
      keys.push(routeSchemaGraphKey(job.schemaImports?.[symbol], symbol));
    }
  }
  for (const cmd of module.commands) {
    for (const field of ["input", "output"] as const) {
      const symbol = cmd[field];
      if (!symbol) continue;
      keys.push(routeSchemaGraphKey(cmd.schemaImports?.[symbol], symbol));
    }
  }
  return keys;
}

export function collectModuleRouteSchemas(
  module: ModuleNode,
  allRouteSchemas: ReadonlyMap<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const owned: Record<string, Record<string, unknown>> = {};
  for (const key of collectModuleSchemaKeys(module)) {
    const schema = allRouteSchemas.get(key);
    if (schema) owned[key] = schema;
  }
  return owned;
}

export function collectModuleRouteSchemaSkips(
  module: ModuleNode,
  allSkips: ReadonlyMap<string, string>,
): Record<string, string> {
  const owned: Record<string, string> = {};
  for (const key of collectModuleSchemaKeys(module)) {
    const skip = allSkips.get(key);
    if (skip) owned[key] = skip;
  }
  return owned;
}

/** 判断边界自身是否接受任意值，不把嵌套扩展字段误当作整个边界无校验。 */
export async function isOpaqueSchema(
  identifier: Identifier,
  declaration: ts.Declaration | undefined,
  ctx: AnalysisContext,
): Promise<boolean> {
  async function opaque(type: ts.Type, seen: Set<ts.Type>): Promise<boolean> {
    if (seen.has(type)) return false;
    const nextSeen = new Set(seen).add(type);
    const kindProperty = (await type.getProperty("~kind"));
    const kind = kindProperty && (await ctx.checker.getTypeOfSymbolAtLocation(kindProperty, identifier));
    if (kind?.isStringLiteralType()) {
      if (kind.value === "Unknown" || kind.value === "Any") return true;
      if (kind.value === "Union" || kind.value === "Intersect") {
        const property = (await type.getProperty(kind.value === "Union" ? "anyOf" : "allOf"));
        if (!property) return true;
        const members = (await ctx.checker.getIndexTypeOfType(
          (await ctx.checker.getTypeOfSymbolAtLocation(property, identifier)), ts.IndexKind.Number,
        ));
        if (!members) return true;
        const branches = members.isUnionType() ? (await members.getTypes()) : [members];
        return kind.value === "Union"
          ? (await ts.asyncSome(branches, async (branch) => (await opaque(branch, nextSeen))))
          : (await ts.asyncEvery(branches, async (branch) => (await opaque(branch, nextSeen))));
      }
      return false;
    }
    return /^T(?:Unknown|Any)\b/.test((await ctx.checker.typeToString(type)));
  }
  if ((await opaque((await ctx.checker.getTypeAtLocation(identifier)), new Set()))) return true;
  const initializer = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  return Boolean(initializer && ts.isCallExpression(initializer) && ts.isPropertyAccessExpression(initializer.expression)
    && ["Unknown", "Any"].includes(initializer.expression.name.text));
}

export function checkedRpc(meta: ObjectLiteralExpression, ctx: AnalysisContext): string | undefined {
  const expression = getProp(meta, "rpc");
  if (!expression) return undefined;
  const value = stringLiteralProp(meta, "rpc");
  if (value?.trim()) return value;
  ctx.diagnostics.push({ severity: "error", code: "invalid-command-rpc",
    file: sourcePath(ctx.rootDir, meta.getSourceFile().fileName), line: lineOf(meta),
    message: "Command rpc must be a non-empty string literal identifying a configured adapter.",
    suggestion: "Declare a named RPC adapter and its tested persistence capabilities." });
  return undefined;
}

export function checkedBranches(meta: ObjectLiteralExpression, ctx: AnalysisContext): CommandBranchNode[] | undefined {
  const expression = getProp(meta, "branches");
  if (!expression) return undefined;
  if (!ts.isArrayLiteralExpression(expression)) {
    ctx.diagnostics.push({
      severity: "error", code: "invalid-command-branches", errorCode: "SC4008", docsUrl: "https://supacloud.dev/errors/SC4008",
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName), line: lineOf(expression),
      message: "Command branches must be an explicit object array.",
      suggestion: "Declare each branch as { when, rpc, transaction, audit, idempotency, boundary }.",
    });
    return undefined;
  }
  const branches: CommandBranchNode[] = [];
  for (const item of expression.elements) {
    if (!ts.isObjectLiteralExpression(item)) {
      ctx.diagnostics.push({
        severity: "error", code: "invalid-command-branches", errorCode: "SC4008", docsUrl: "https://supacloud.dev/errors/SC4008",
        file: sourcePath(ctx.rootDir, item.getSourceFile().fileName), line: lineOf(item),
        message: "Command branches entries must be object literals.",
      });
      continue;
    }
    const when = stringLiteralProp(item, "when");
    const rpc = stringLiteralProp(item, "rpc");
    const transaction = checkedCommandMode(item, "transaction", ctx, "command branch") ?? "none";
    const audit = stringLiteralProp(item, "audit");
    const idempotency = checkedCommandMode(item, "idempotency", ctx, "command branch") ?? "none";
    const boundary = stringLiteralProp(item, "boundary");
    const validBoundary = boundary === undefined || boundary === "database" || boundary === "external";
    const validWhen = when !== undefined && /^(?:[A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*\s*===\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.test(when);
    if (!when || !validWhen || !rpc?.trim() || !validBoundary) {
      ctx.diagnostics.push({
        severity: "error", code: "invalid-command-branches", errorCode: "SC4008", docsUrl: "https://supacloud.dev/errors/SC4008",
        file: sourcePath(ctx.rootDir, item.getSourceFile().fileName), line: lineOf(item),
        message: "Command branches require a restricted equality selector, a non-empty rpc, and a valid boundary.",
        suggestion: "Use when: 'resource === \"value\"' (or body.resource/params.resource/query.resource), plus a named RPC adapter.",
      });
      continue;
    }
    branches.push({
      when, rpc, transaction,
      ...(audit === undefined ? {} : { audit }),
      idempotency,
      ...(boundary === undefined ? {} : { boundary }),
    });
  }
  if (branches.length === 0) return [];
  if (new Set(branches.map((branch) => branch.when)).size !== branches.length) {
    ctx.diagnostics.push({
      severity: "error", code: "duplicate-command-branch", errorCode: "SC4008", docsUrl: "https://supacloud.dev/errors/SC4008",
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName), line: lineOf(expression),
      message: "Command branches must use distinct selectors.",
      suggestion: "Make each branch selector mutually distinct.",
    });
  }
  return branches;
}

export function checkedBranchesFallback(meta: ObjectLiteralExpression, ctx: AnalysisContext): "reject" | "command" | undefined {
  const expression = getProp(meta, "branchesFallback");
  if (!expression) return undefined;
  const value = stringLiteralProp(meta, "branchesFallback");
  if (value === "reject" || value === "command") return value;
  ctx.diagnostics.push({
    severity: "error", code: "invalid-command-branches-fallback", errorCode: "SC4009", docsUrl: "https://supacloud.dev/errors/SC4009",
    file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName), line: lineOf(expression),
    message: "Command branchesFallback must be 'reject' or 'command'.",
    suggestion: "Use branchesFallback: 'command' only when the command handler owns the unmatched-input boundary.",
  });
  return undefined;
}

/**
 * Dependency resolution for class provider / controller:
 * @Injectable({ deps }) > constructor @Inject parameter decorator > constructor parameter type name
 * (only when type name is a known class / known token); otherwise marked missing.
 */
export async function classDeps(
  cls: ClassDeclaration,
  ctx: AnalysisContext,
): Promise<{
  deps: string[];
  dependencyOptions: DependencyOptions[];
  optionalDeps: string[];
  selfDeps: string[];
  skipSelfDeps: string[];
  hostDeps: string[];
  functionalInjects: FunctionalInjectNode[];
  missing: boolean;
}> {
  const injectable = (await parseInjectableOptions(cls, ctx));
  const ctor = cls.members.find(ts.isConstructorDeclaration);
  const deps: string[] = injectable?.deps ? [...injectable.deps] : [];
  const dependencyOptions: DependencyOptions[] = deps.map(() => ({}));
  const optionalDeps: string[] = [];
  const selfDeps: string[] = [];
  const skipSelfDeps: string[] = [];
  const hostDeps: string[] = [];
  const functionalInjects: FunctionalInjectNode[] = [];
  let missing: boolean = false;

  if (!injectable?.deps && ctor && ctor.parameters.length > 0) {
    const injectParams = (await parseInjectParams(cls, ctx));
    const optionalIndices = parseOptionalParams(cls);
    const selfIndices = parseModifierParams(cls, "Self");
    const skipSelfIndices = parseModifierParams(cls, "SkipSelf");
    const hostIndices = parseModifierParams(cls, "Host");
    ctor.parameters.forEach((param, index) => {
      const isOptional = optionalIndices.has(index);
      const injected = injectParams.get(index);
      const tokenName = injected ?? paramTypeTokenName(param, ctx);
      if (tokenName) {
        deps.push(tokenName);
        dependencyOptions.push({ optional: isOptional, self: selfIndices.has(index), skipSelf: skipSelfIndices.has(index), host: hostIndices.has(index) });
        if (isOptional) optionalDeps.push(tokenName);
        if (selfIndices.has(index)) selfDeps.push(tokenName);
        if (skipSelfIndices.has(index)) skipSelfDeps.push(tokenName);
        if (hostIndices.has(index)) hostDeps.push(tokenName);
      } else {
        // Optional changes absence handling, not the requirement for a static token.
        missing = true;
      }
    });
  }

  // Property-level inject() calls (Angular functional DI syntax: private foo = inject(TOKEN)).
  for (const prop of cls.members.filter(ts.isPropertyDeclaration)) {
    const init = prop.initializer;
    if (init && ts.isCallExpression(init)) {
      const callName = nodeText(init.expression).split(".").pop();
      if (callName === "inject") {
        const [tokenArg, optionsArg] = init.arguments;
        if (tokenArg) {
          const tokenName = (await tokenText(tokenArg, ctx));
          const unwrappedToken = unwrapForwardRef(tokenArg);
          const known = ts.isStringLiteral(unwrappedToken)
            || (ts.isIdentifier(unwrappedToken)
              && (ctx.tokensByName.has(tokenName) || ctx.classesByName.has(tokenName)));
          if (!known) {
            missing = true;
            continue;
          }
          if (!deps.includes(tokenName)) deps.push(tokenName);
          const options = optionsArg && ts.isObjectLiteralExpression(optionsArg)
            ? {
                optional: booleanProp(optionsArg, "optional") ?? false,
                self: booleanProp(optionsArg, "self") ?? false,
                skipSelf: booleanProp(optionsArg, "skipSelf") ?? false,
                host: booleanProp(optionsArg, "host") ?? false,
              }
            : { optional: false, self: false, skipSelf: false, host: false };
          if (options.optional && !optionalDeps.includes(tokenName)) optionalDeps.push(tokenName);
          if (options.self && !selfDeps.includes(tokenName)) selfDeps.push(tokenName);
          if (options.skipSelf && !skipSelfDeps.includes(tokenName)) skipSelfDeps.push(tokenName);
          if (options.host && !hostDeps.includes(tokenName)) hostDeps.push(tokenName);
          if (!functionalInjects.some((entry) => entry.token === tokenName)) {
            const declaration = ts.isIdentifier(unwrappedToken) ? (await resolveDeclaration(unwrappedToken, ctx))[0] : undefined;
            const localFile = declaration && isProjectSourcePath(declaration.getSourceFile().fileName, ctx.rootDir)
              ? declaration.getSourceFile().fileName : undefined;
            const importModule = declaration && !localFile && ts.isIdentifier(unwrappedToken)
              ? (await importModuleOf(unwrappedToken, ctx)) : undefined;
            functionalInjects.push({
              token: tokenName,
              expression: nodeText(unwrappedToken),
              ...(localFile ? { importPath: modulePath(ctx.rootDir, localFile) } : {}),
              ...(importModule === undefined ? {} : { importModule }),
              ...options,
            });
          }
        }
      }
    }
  }

  return { deps, dependencyOptions, optionalDeps, selfDeps, skipSelfDeps, hostDeps, functionalInjects, missing };
}

/** Fallback for constructor parameter type name: only used if type name references a known class or known InjectionToken variable. */
export function paramTypeTokenName(param: ParameterDeclaration, ctx: AnalysisContext): string | undefined {
  const typeNode = param.type;
  if (!typeNode) return undefined;
  const text = nodeText(typeNode).replace(/<.*>$/, "").replace(/\[\]$/, "").trim();
  if (ctx.classesByName.has(text)) return text;
  if (ctx.tokensByName.has(text)) return text;
  return undefined;
}

// ---------------------------------------------------------------------------
// AST Utilities
// ---------------------------------------------------------------------------

export function extractJsDocExperimentalTag(node: ts.Node): string | undefined {
  for (const tag of ts.getJSDocTags(node)) {
    if (tag.tagName.text.toLowerCase() === "experimental") {
      const rawComment: unknown = tag.comment;
      const comment = typeof rawComment === "string"
        ? rawComment.trim()
        : Array.isArray(rawComment)
          ? rawComment.map((part: unknown) => {
              if (typeof part === "string") return part;
              if (part !== null && typeof part === "object" && "text" in part) {
                const text = (part as { text?: unknown }).text;
                return typeof text === "string" ? text : "";
              }
              return "";
            }).join("").trim()
          : "";
      return comment.length > 0 ? comment : "Marked @experimental";
    }
  }
  return undefined;
}

export async function parseInjectableOptions(
  cls: ClassDeclaration,
  ctx?: AnalysisContext,
): Promise<{ scope?: Scope; providedIn?: "root"; deps?: string[]; experimental?: string; internal?: InternalVisibilityContract } | undefined> {
  const dec = findDecorator(cls, "Injectable");
  if (!dec) return undefined;
  const { extractInternalVisibilityFromClass } = await import("./internal-visibility");
  const internal = extractInternalVisibilityFromClass(cls);
  const jsDocExperimental = extractJsDocExperimentalTag(cls);
  const obj = decoratorObjectArg(dec);
  if (!obj) {
    return {
      ...(jsDocExperimental ? { experimental: jsDocExperimental } : {}),
      ...(internal ? { internal } : {}),
    };
  }
  const scope = stringLiteralProp(obj, "scope");
  const providedIn = stringLiteralProp(obj, "providedIn");
  const experimental = stringLiteralProp(obj, "experimental")?.trim() || jsDocExperimental;
  const depsExpr = getProp(obj, "deps");
  return {
    ...(scope && isScope(scope) ? { scope } : {}),
    ...(providedIn === "root" ? { providedIn } : {}),
    ...(experimental ? { experimental } : {}),
    ...(internal ? { internal } : {}),
    ...(depsExpr ? { deps: (await ts.asyncMap(arrayProp(obj, "deps"), async (el) => (ctx ? (await tokenNameOf(el, ctx)).name : nodeText(el)))) } : {}),
  };
}

/** Constructor @Inject(token) parameter decorator -> parameter index -> token name. */
export async function parseInjectParams(cls: ClassDeclaration, ctx: AnalysisContext): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  const ctor = cls.members.find(ts.isConstructorDeclaration);
  if (!ctor) return result;
  (await ts.asyncForEach(ctor.parameters, async (param, index) => {
    for (const dec of decoratorsOf(param)) {
      if (decoratorName(dec) !== "Inject") continue;
      const arg = decoratorArguments(dec)[0];
      if (arg) result.set(index, (await tokenText(arg, ctx)));
    }
  }));
  return result;
}

/** Constructor @Optional() parameter decorator or question token -> parameter indices. */
export function parseOptionalParams(cls: ClassDeclaration): Set<number> {
  const result = new Set<number>();
  const ctor = cls.members.find(ts.isConstructorDeclaration);
  if (!ctor) return result;
  ctor.parameters.forEach((param, index) => {
    for (const dec of decoratorsOf(param)) {
      if (decoratorName(dec) === "Optional") result.add(index);
    }
    if (param.questionToken) result.add(index);
  });
  return result;
}

export function parseModifierParams(cls: ClassDeclaration, modifierName: string): Set<number> {
  const result = new Set<number>();
  const ctor = cls.members.find(ts.isConstructorDeclaration);
  if (!ctor) return result;
  ctor.parameters.forEach((param, index) => {
    for (const dec of decoratorsOf(param)) {
      if (decoratorName(dec) === modifierName) result.add(index);
    }
  });
  return result;
}

export function unwrapForwardRef(expr: Expression): Expression {
  if (ts.isCallExpression(expr)) {
    const exprText = nodeText(expr.expression);
    if (exprText === "forwardRef" || exprText.endsWith(".forwardRef")) {
      const arg = expr.arguments[0];
      if (arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))) {
        const body = arg.body;
        if (body && ts.isExpression(body)) {
          return unwrapForwardRef(body);
        }
      }
    }
  }
  return expr;
}

export async function tokenText(expr: Expression, ctx: AnalysisContext): Promise<string> {
  const unwrapped = unwrapForwardRef(expr);
  if (ts.isStringLiteral(unwrapped)) return unwrapped.text;
  if (ts.isIdentifier(unwrapped)) {
    const decl = (await resolveDeclaration(unwrapped, ctx))[0];
    if (decl && ts.isClassDeclaration(decl)) return decl.name?.text ?? unwrapped.text;
    if (decl && ts.isVariableDeclaration(decl)) return variableName(decl);
  }
  return nodeText(unwrapped);
}

export async function resolveScope(
  input: { explicit?: Scope; cls?: ClassDeclaration; tokenName: string },
  ctx: AnalysisContext,
): Promise<Scope> {
  if (input.explicit) return input.explicit;
  if (input.cls) {
    const injectable = (await parseInjectableOptions(input.cls, ctx));
    if (injectable?.scope) return injectable.scope;
  }
  const token = ctx.tokensByName.get(input.tokenName);
  if (token?.scope) return token.scope;
  return "application";
}

/** Identifier -> token name + kind (resolves across imports to declaration). */
export async function tokenNameOf(expr: Expression, ctx: AnalysisContext): Promise<{ name: string; kind: TokenKind }> {
  const unwrapped = unwrapForwardRef(expr);
  if (ts.isIdentifier(unwrapped)) {
    const decl = (await resolveDeclaration(unwrapped, ctx))[0];
    if (decl && ts.isClassDeclaration(decl)) {
      return { name: decl.name?.text ?? nodeText(expr), kind: "class" };
    }
    if (decl && ts.isVariableDeclaration(decl)) {
      const name = variableName(decl);
      return { name, kind: ctx.tokensByName.has(name) ? "injection-token" : "class" };
    }
    if (ctx.tokensByName.has(unwrapped.text)) {
      return { name: unwrapped.text, kind: "injection-token" };
    }
  }
  return { name: nodeText(expr), kind: "class" };
}

/** Resolves identifier to its declarations (following import and barrel re-export aliases). */
export async function resolveDeclaration(id: Identifier, ctx: AnalysisContext): Promise<ts.Declaration[]> {
  let symbol = id.parent && ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
    ? (await ctx.checker.getShorthandAssignmentValueSymbol(id.parent))
    : (await ctx.checker.getSymbolAtLocation(id));
  if (!symbol) return [];
  let declarations = (await ts.declarationsOf(symbol));
  for (let guard: number = 0; guard < 8; guard += 1) {
    const isAlias = (symbol.flags & ts.SymbolFlags.Alias) !== 0 || declarations.some(
      (d) =>
        ts.isImportSpecifier(d)
        || ts.isImportClause(d)
        || ts.isNamespaceImport(d)
        || ts.isExportSpecifier(d),
    );
    if (!isAlias) break;
    if (!(symbol.flags & ts.SymbolFlags.Alias)) break;
    const aliased = (await ctx.checker.getAliasedSymbol(symbol));
    if (aliased === symbol) break;
    symbol = aliased;
    declarations = (await ts.declarationsOf(aliased));
  }
  return declarations;
}

/** File path where identifier is defined (relative to rootDir, stripped of extension) for import generation. */
export async function importPathOf(id: Identifier, ctx: AnalysisContext): Promise<string | undefined> {
  const decl = (await resolveDeclaration(id, ctx))[0];
  if (decl) return modulePath(ctx.rootDir, decl.getSourceFile().fileName);
  return undefined;
}

/** Package specifier for an imported symbol declared outside the project source tree. */
export async function importModuleOf(id: Identifier, ctx: AnalysisContext): Promise<string | undefined> {
  const symbol = (await ctx.checker.getSymbolAtLocation(id));
  const declarations = (await ts.declarationsOf(symbol));
  for (const declaration of declarations) {
    let current: ts.Node | undefined = declaration;
    while (current) {
      if (ts.isImportDeclaration(current)) {
        const moduleSpecifier = current.moduleSpecifier;
        return ts.isStringLiteral(moduleSpecifier) ? moduleSpecifier.text : undefined;
      }
      current = current.parent;
    }
  }
  return undefined;
}

export function findDecorator(cls: ClassDeclaration, name: string): Decorator | undefined {
  return decoratorsOf(cls).find((dec) => decoratorName(dec) === name);
}

export function decoratorName(dec: Decorator): string | undefined {
  const expr = dec.expression;
  if (ts.isCallExpression(expr)) {
    return nodeText(expr.expression).split(".").pop();
  }
  if (ts.isIdentifier(expr)) return expr.text;
  return undefined;
}

export function decoratorObjectArg(dec: Decorator): ObjectLiteralExpression | undefined {
  const expr = dec.expression;
  if (!ts.isCallExpression(expr)) return undefined;
  const arg = expr.arguments[0];
  return arg && ts.isObjectLiteralExpression(arg) ? arg : undefined;
}

export function getProp(obj: ObjectLiteralExpression, name: string): Expression | undefined {
  const prop = obj.properties.find((item) =>
    (ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item))
    && propertyName(item.name) === name,
  );
  if (!prop) return undefined;
  if (ts.isPropertyAssignment(prop)) return prop.initializer;
  if (ts.isShorthandPropertyAssignment(prop)) return ts.isIdentifier(prop.name) ? prop.name : undefined;
  return undefined;
}

export function toCompilerDiagnostic(diagnostic: ts.Diagnostic, rootDir: string): Diagnostic {
  const file = diagnostic.file;
  const position = file && diagnostic.start !== undefined
    ? file.getLineAndCharacterOfPosition(diagnostic.start)
    : undefined;
  return {
    severity: diagnostic.category === ts.DiagnosticCategory.Error ? "error" : "warn",
    code: `typescript-${diagnostic.code}`,
    errorCode: `TS${diagnostic.code}`,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    ...(file ? { file: sourcePath(rootDir, file.fileName) } : {}),
    ...(position ? { line: position.line + 1 } : {}),
  };
}

export function stringLiteralProp(obj: ObjectLiteralExpression, name: string): string | undefined {
  const expr = getProp(obj, name);
  return expr && ts.isStringLiteral(expr) ? expr.text : undefined;
}

export function numberLiteralProp(obj: ObjectLiteralExpression, name: string): number | undefined {
  const expr = getProp(obj, name);
  if (!expr || !ts.isNumericLiteral(expr)) return undefined;
  const value = Number(expr.text);
  return Number.isFinite(value) ? value : undefined;
}

export function booleanLiteralProp(obj: ObjectLiteralExpression, name: string): boolean | undefined {
  const expr = getProp(obj, name);
  if (!expr || !isBooleanLiteral(expr)) return undefined;
  return expr.kind === ts.SyntaxKind.TrueKeyword;
}

export function isBooleanLiteral(expr: Expression): boolean {
  return expr.kind === ts.SyntaxKind.TrueKeyword || expr.kind === ts.SyntaxKind.FalseKeyword;
}

export function invalidBooleanProp(obj: ObjectLiteralExpression, name: string): boolean {
  const expr = getProp(obj, name);
  return expr !== undefined && !isBooleanLiteral(expr);
}

export function arrayProp(obj: ObjectLiteralExpression, name: string): Expression[] {
  const expr = getProp(obj, name);
  return expr && ts.isArrayLiteralExpression(expr) ? [...expr.elements] : [];
}

export async function operationAspectContract(expression: ts.Expression, checker: ts.TypeChecker): Promise<AspectRefNode["operation"]> {
  if (!ts.isCallExpression(expression)) return undefined;
  const origin = await apiOrigin(expression.expression, checker);
  if (origin?.name !== "defineOperationAspect"
    || !["@supacloud/app", "@supacloud/app/core", "@supacloud/app/execution"].includes(origin.module)) return undefined;
  const contract = expression.arguments[0];
  if (!contract || !ts.isObjectLiteralExpression(contract) || contract.properties.some(ts.isSpreadAssignment)) return undefined;
  const kind = stringLiteralProp(contract, "kind");
  const name = stringLiteralProp(contract, "name");
  return (kind === "route" || kind === "command" || kind === "job") && name?.trim() ? { kind, name } : undefined;
}

function unwrapSyntaxOnlyAspectExpr(expr: Expression): Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertion(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

async function resolveConstVariableInitializer(
  id: Identifier,
  ctx: AnalysisContext,
): Promise<ts.Expression | undefined> {
  for (const decl of await resolveDeclaration(id, ctx)) {
    if (
      ts.isVariableDeclaration(decl)
      && ts.isVariableDeclarationList(decl.parent)
      && (decl.parent.flags & ts.NodeFlags.Const) !== 0
      && decl.initializer !== undefined
    ) {
      return decl.initializer;
    }
  }
  return undefined;
}

function resolveBuiltinAppImportSpecifier(
  candidate: ts.Declaration,
): { readonly exportedName: string; readonly moduleSpecifier: string } | undefined {
  if (!ts.isImportSpecifier(candidate)) return undefined;
  const importDecl = candidate.parent?.parent?.parent;
  if (!importDecl || !ts.isImportDeclaration(importDecl) || !ts.isStringLiteral(importDecl.moduleSpecifier)) {
    return undefined;
  }
  const moduleSpecifier = importDecl.moduleSpecifier.text;
  if (moduleSpecifier !== "@supacloud/app" && !moduleSpecifier.startsWith("@supacloud/app/")) {
    return undefined;
  }
  const exportedName = (candidate.propertyName ?? candidate.name).text;
  return { exportedName, moduleSpecifier };
}

async function isInvokedStaticAspectFactoryInitializer(
  init: ts.Expression,
  ctx: AnalysisContext,
): Promise<{ ok: boolean; factoryDecl?: ts.Declaration; factoryArgs?: StaticAspectJsonValue[] }> {
  const unwrapped = unwrapSyntaxOnlyAspectExpr(init);
  if (!ts.isCallExpression(unwrapped)) return { ok: false };
  const callee = unwrapSyntaxOnlyAspectExpr(unwrapped.expression);
  if (!ts.isIdentifier(callee)) return { ok: false };
  const origin = await apiOrigin(unwrapped.expression, ctx.checker);
  if (
    origin !== undefined
    && (origin.module === "@supacloud/app" || origin.module.startsWith("@supacloud/app/"))
    && !BUILTIN_ASPECT_FACTORY_NAMES.has(origin.name)
  ) {
    return { ok: false };
  }
  for (const cand of await resolveDeclaration(callee, ctx)) {
    const builtinImp = resolveBuiltinAppImportSpecifier(cand);
    if (builtinImp !== undefined && !BUILTIN_ASPECT_FACTORY_NAMES.has(builtinImp.exportedName)) {
      continue;
    }
    const isExternalPkgFile =
      cand.getSourceFile().isDeclarationFile
      || !isProjectSourcePath(cand.getSourceFile().fileName, ctx.rootDir);
    const isFactoryVar =
      !isExternalPkgFile
      && ts.isVariableDeclaration(cand)
      && ts.isVariableDeclarationList(cand.parent)
      && (cand.parent.flags & ts.NodeFlags.Const) !== 0
      && cand.initializer !== undefined
      && (
        isStaticAspectFactoryBuilderCall(cand.initializer)
        || ts.isArrowFunction(cand.initializer)
        || ts.isFunctionExpression(cand.initializer)
      );
    const isFactoryFn = !isExternalPkgFile && ts.isFunctionDeclaration(cand);
    const isLibraryFactory =
      (builtinImp !== undefined && BUILTIN_ASPECT_FACTORY_NAMES.has(builtinImp.exportedName))
      || (
        isExternalPkgFile
        && (
          (ts.isFunctionDeclaration(cand) && cand.name !== undefined && BUILTIN_ASPECT_FACTORY_NAMES.has(cand.name.text))
          || (
            ts.isVariableDeclaration(cand)
            && (
              BUILTIN_ASPECT_FACTORY_NAMES.has(variableName(cand))
              || (cand.type !== undefined && /\b(?:Injectable|Static)AspectFactory\b/.test(nodeText(cand.type)))
            )
          )
        )
      );
    if (isFactoryVar || isFactoryFn || isLibraryFactory) {
      const parsedArgs: StaticAspectJsonValue[] = [];
      let allStatic = true;
      for (const arg of unwrapped.arguments) {
        if (ts.isSpreadElement(arg)) {
          allStatic = false;
          break;
        }
        const p = await extractStaticAspectJsonLiteral(arg, (id) => resolveConstVariableInitializer(id, ctx));
        if (!p.ok) {
          allStatic = false;
          break;
        }
        parsedArgs.push(p.value);
      }
      return {
        ok: true,
        factoryDecl: cand,
        ...(allStatic ? { factoryArgs: parsedArgs } : {}),
      };
    }
  }
  return { ok: false };
}

export async function parseSingleAspectElement(
  rawElement: Expression,
  ctx: AnalysisContext,
  owner: string,
): Promise<AspectRefNode | undefined> {
  const element = unwrapSyntaxOnlyAspectExpr(rawElement);
  const projectRoot = dirname(ctx.rootDir);

  if (ts.isIdentifier(element)) {
    let declaration: ts.Declaration | undefined;
    let builtinStaticImport: { readonly exportedName: string; readonly moduleSpecifier: string } | undefined;
    let factoryBackedMetaDecl: ts.Declaration | undefined;
    let factoryBackedMetaArgs: StaticAspectJsonValue[] | undefined;
    let uncalledFactoryDetected = false;

    for (const candidate of await resolveDeclaration(element, ctx)) {
      const builtinImp = resolveBuiltinAppImportSpecifier(candidate);
      if (builtinImp) {
        if (BUILTIN_ASPECT_FACTORY_NAMES.has(builtinImp.exportedName)) {
          uncalledFactoryDetected = true;
          break;
        }
        if (BUILTIN_ASPECT_INTRINSIC_META[builtinImp.exportedName] !== undefined) {
          builtinStaticImport = builtinImp;
          break;
        }
      }
      if (
        ts.isVariableDeclaration(candidate)
        && ts.isVariableDeclarationList(candidate.parent)
        && (candidate.parent.flags & ts.NodeFlags.Const) !== 0
        && candidate.initializer !== undefined
        && isStaticAspectFactoryBuilderCall(candidate.initializer)
      ) {
        uncalledFactoryDetected = true;
        break;
      }
      const isExternalPkgFile =
        candidate.getSourceFile().isDeclarationFile
        || !isProjectSourcePath(candidate.getSourceFile().fileName, ctx.rootDir);
      if (
        isExternalPkgFile
        && (
          (ts.isFunctionDeclaration(candidate) && candidate.name !== undefined && BUILTIN_ASPECT_FACTORY_NAMES.has(candidate.name.text))
          || (
            ts.isVariableDeclaration(candidate)
            && (
              BUILTIN_ASPECT_FACTORY_NAMES.has(variableName(candidate))
              || (candidate.type !== undefined && /\b(?:Injectable|Static)AspectFactory\b/.test(nodeText(candidate.type)))
            )
          )
        )
      ) {
        uncalledFactoryDetected = true;
        break;
      }

      let isFactoryInitializedConst = false;
      if (
        ts.isVariableDeclaration(candidate)
        && ts.isVariableDeclarationList(candidate.parent)
        && (candidate.parent.flags & ts.NodeFlags.Const) !== 0
        && candidate.initializer !== undefined
      ) {
        const invokedFactory = await isInvokedStaticAspectFactoryInitializer(candidate.initializer, ctx);
        if (invokedFactory.ok) {
          isFactoryInitializedConst = true;
          factoryBackedMetaDecl = invokedFactory.factoryDecl;
          factoryBackedMetaArgs = invokedFactory.factoryArgs;
        }
      }

      const isSourceStaticVar =
        ts.isVariableDeclaration(candidate)
        && ts.isVariableDeclarationList(candidate.parent)
        && (candidate.parent.flags & ts.NodeFlags.Const) !== 0
        && candidate.initializer !== undefined
        && (
          ts.isArrowFunction(candidate.initializer)
          || ts.isFunctionExpression(candidate.initializer)
          || isStaticAspectBuilderCall(candidate.initializer)
          || isFactoryInitializedConst
          || (await operationAspectContract(candidate.initializer, ctx.checker)) !== undefined
        );
      const isLibraryStaticAspectConst =
        ts.isVariableDeclaration(candidate)
        && isExternalPkgFile
        && ts.isVariableDeclarationList(candidate.parent)
        && (candidate.parent.flags & ts.NodeFlags.Const) !== 0
        && !BUILTIN_ASPECT_FACTORY_NAMES.has(variableName(candidate))
        && (
          BUILTIN_ASPECT_INTRINSIC_META[variableName(candidate)] !== undefined
          || (
            candidate.type !== undefined
            && !/\b(?:Injectable|Static)AspectFactory\b/.test(nodeText(candidate.type))
            && /\b(?:Injectable|Route|Command|Job)?Aspect\b/.test(nodeText(candidate.type))
          )
        );
      const isPlainSourceFunction =
        ts.isFunctionDeclaration(candidate)
        && (!isExternalPkgFile || (candidate.name !== undefined && !BUILTIN_ASPECT_FACTORY_NAMES.has(candidate.name.text)));

      if (isPlainSourceFunction || isSourceStaticVar || isLibraryStaticAspectConst) {
        declaration = candidate;
        break;
      }
    }

    if (uncalledFactoryDetected) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-aspect-reference",
        message: `${owner} 引用了参数化切面工厂 '${element.text}' 但未提供配置参数调用`,
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        suggestion: `请使用编译期静态 JSON 字面量调用该切面工厂，例如 aspects: [${element.text}({ ... })]。`,
        errorCode: "SC4011",
        docsUrl: "https://supacloud.dev/errors/SC4011",
      });
      return undefined;
    }

    if (builtinStaticImport) {
      const builtinMeta = BUILTIN_ASPECT_INTRINSIC_META[builtinStaticImport.exportedName] ?? {};
      return {
        name: builtinStaticImport.exportedName,
        expression: element.text,
        importModule: builtinStaticImport.moduleSpecifier,
        ...builtinMeta,
      };
    }

    if (!declaration) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-aspect-reference",
        message: `${owner} 引用了 '${element.text}'，但它不是可静态解析的 aspect 函数`,
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        suggestion: "aspect 必须直接引用函数声明、箭头函数、defineStaticAspect、defineBoundaryAdvice、defineInjectableAspect、静态字面量参数化切面工厂调用，或由 defineOperationAspect 初始化的常量。",
        errorCode: "SC4011",
        docsUrl: "https://supacloud.dev/errors/SC4011",
      });
      return undefined;
    }

    const name = ts.isFunctionDeclaration(declaration)
      ? declaration.name?.text
      : ts.isVariableDeclaration(declaration)
        ? variableName(declaration)
        : undefined;
    if (!name) return undefined;
    const declaredFile = declaration.getSourceFile().fileName;
    const projectLocal = isProjectSourcePath(declaredFile, ctx.rootDir);
    const importModule = projectLocal ? undefined : await importModuleOf(element, ctx);
    const operation = ts.isVariableDeclaration(declaration) && declaration.initializer
      ? await operationAspectContract(declaration.initializer, ctx.checker) : undefined;
    let intrinsicMeta =
      ts.isVariableDeclaration(declaration) && declaration.initializer
        ? await extractStaticAspectMetadataFromExpression(declaration.initializer, {
            projectRoot,
            resolveTokenName: (tokExpr) => tokenText(tokExpr, ctx),
          })
        : (importModule?.startsWith("@supacloud/app") ? (BUILTIN_ASPECT_INTRINSIC_META[name] ?? {}) : {});
    if (Object.keys(intrinsicMeta).length === 0 && factoryBackedMetaDecl) {
      intrinsicMeta = await extractStaticAspectMetadataFromDeclarationOrExpression(factoryBackedMetaDecl, {
        projectRoot,
        resolveTokenName: (tokExpr) => tokenText(tokExpr, ctx),
        ...(factoryBackedMetaArgs !== undefined ? { factoryArgs: factoryBackedMetaArgs } : {}),
      });
    }
    return {
      ...(operation ? { operation } : {}),
      ...(projectLocal ? { file: sourcePath(ctx.rootDir, declaredFile) } : {}),
      name,
      expression: element.text,
      ...(projectLocal ? { importPath: modulePath(ctx.rootDir, declaredFile) } : {}),
      ...(importModule === undefined ? {} : { importModule }),
      ...intrinsicMeta,
    };
  }

  if (ts.isCallExpression(element)) {
    const callee = unwrapSyntaxOnlyAspectExpr(element.expression);
    if (!ts.isIdentifier(callee)) {
      ctx.diagnostics.push({
        severity: "error",
        code: "dynamic-aspect-reference",
        message: `${owner} 的 aspects 包含无法静态编译的动态调用表达式 '${nodeText(element)}'`,
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        suggestion: "参数化切面只能直接调用具名导入或本文件的静态切面工厂标识符，例如 aspects: [timeoutFactory({ budgetMs: 250 })]。",
        errorCode: "SC4010",
        docsUrl: "https://supacloud.dev/errors/SC4010",
      });
      return undefined;
    }

    const factoryArgs: StaticAspectJsonValue[] = [];
    for (const arg of element.arguments) {
      if (ts.isSpreadElement(arg)) {
        ctx.diagnostics.push({
          severity: "error",
          code: "dynamic-aspect-reference",
          message: `${owner} 的参数化切面调用 '${nodeText(element)}' 不能使用展开参数 '...'`,
          file: sourcePath(ctx.rootDir, arg.getSourceFile().fileName),
          line: lineOf(arg),
          suggestion: "将参数写为显式编译期静态 JSON 字面量（原始值、数组或纯对象）。",
          errorCode: "SC4010",
          docsUrl: "https://supacloud.dev/errors/SC4010",
        });
        return undefined;
      }
      const parsedArg = await extractStaticAspectJsonLiteral(
        arg,
        (id) => resolveConstVariableInitializer(id, ctx),
      );
      if (!parsedArg.ok) {
        ctx.diagnostics.push({
          severity: "error",
          code: "dynamic-aspect-reference",
          message: `${owner} 的参数化切面调用 '${nodeText(element)}' 包含非编译期静态 JSON 字面量参数 (${parsedArg.reason})`,
          file: sourcePath(ctx.rootDir, arg.getSourceFile().fileName),
          line: lineOf(arg),
          suggestion: "参数化切面工厂参数只能使用编译期静态 JSON 字面量或顶层 const 字面量常量（禁止闭包、函数或运行时变量）。",
          errorCode: "SC4010",
          docsUrl: "https://supacloud.dev/errors/SC4010",
        });
        return undefined;
      }
      factoryArgs.push(parsedArg.value);
    }

    let factoryDeclaration: ts.Declaration | undefined;
    let builtinFactoryImport: { readonly exportedName: string; readonly moduleSpecifier: string } | undefined;
    let calledNonFactoryAspect = false;
    const origin = await apiOrigin(element.expression, ctx.checker);
    if (
      origin !== undefined
      && (origin.module === "@supacloud/app" || origin.module.startsWith("@supacloud/app/"))
      && !BUILTIN_ASPECT_FACTORY_NAMES.has(origin.name)
      && BUILTIN_ASPECT_INTRINSIC_META[origin.name] !== undefined
    ) {
      calledNonFactoryAspect = true;
    }
    if (!calledNonFactoryAspect) {
      for (const candidate of await resolveDeclaration(callee, ctx)) {
        const builtinImp = resolveBuiltinAppImportSpecifier(candidate);
        if (builtinImp) {
          if (BUILTIN_ASPECT_FACTORY_NAMES.has(builtinImp.exportedName)) {
            builtinFactoryImport = builtinImp;
            break;
          }
          if (BUILTIN_ASPECT_INTRINSIC_META[builtinImp.exportedName] !== undefined) {
            calledNonFactoryAspect = true;
            break;
          }
        }
        const isExternalPkgFile =
          candidate.getSourceFile().isDeclarationFile
          || !isProjectSourcePath(candidate.getSourceFile().fileName, ctx.rootDir);
        if (
          ts.isVariableDeclaration(candidate)
          && ts.isVariableDeclarationList(candidate.parent)
          && (candidate.parent.flags & ts.NodeFlags.Const) !== 0
          && candidate.initializer !== undefined
        ) {
          if (
            isStaticAspectBuilderCall(candidate.initializer)
            || (await operationAspectContract(candidate.initializer, ctx.checker)) !== undefined
          ) {
            calledNonFactoryAspect = true;
            break;
          }
          if (
            isStaticAspectFactoryBuilderCall(candidate.initializer)
            || ts.isArrowFunction(candidate.initializer)
            || ts.isFunctionExpression(candidate.initializer)
          ) {
            factoryDeclaration = candidate;
            break;
          }
        }
        if (!isExternalPkgFile && ts.isFunctionDeclaration(candidate)) {
          factoryDeclaration = candidate;
          break;
        }
        if (isExternalPkgFile) {
          const symName = ts.isFunctionDeclaration(candidate)
            ? candidate.name?.text
            : ts.isVariableDeclaration(candidate)
              ? variableName(candidate)
              : undefined;
          if (
            symName
            && !BUILTIN_ASPECT_FACTORY_NAMES.has(symName)
            && BUILTIN_ASPECT_INTRINSIC_META[symName] !== undefined
          ) {
            calledNonFactoryAspect = true;
            break;
          }
          const typeStr = ts.isVariableDeclaration(candidate) && candidate.type ? nodeText(candidate.type) : "";
          if (
            (symName && BUILTIN_ASPECT_FACTORY_NAMES.has(symName))
            || /\b(?:Injectable|Static)AspectFactory\b/.test(typeStr)
            || (ts.isFunctionDeclaration(candidate) && candidate.type !== undefined && /\b(?:Route|Command|Job)?Aspect\b/.test(nodeText(candidate.type)))
          ) {
            factoryDeclaration = candidate;
            break;
          }
        }
      }
    }

    if (calledNonFactoryAspect) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-aspect-reference",
        message: `${owner} 将普通静态切面 '${callee.text}' 当作切面工厂调用`,
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        suggestion: `直接引用切面标识符 aspects: [${callee.text}]，或改用 defineStaticAspectFactory 定义参数化切面工厂。`,
        errorCode: "SC4011",
        docsUrl: "https://supacloud.dev/errors/SC4011",
      });
      return undefined;
    }

    if (builtinFactoryImport) {
      const name = builtinFactoryImport.exportedName;
      const builtin = BUILTIN_ASPECT_INTRINSIC_META[name];
      let intrinsicMeta = builtin ? { ...builtin } : {};
      if (builtin && (name === "createRedactionAspect" || name === "createCompiledRedactorAspect")) {
        const firstObj = factoryArgs[0];
        if (
          firstObj !== null
          && firstObj !== undefined
          && typeof firstObj === "object"
          && !Array.isArray(firstObj)
          && (firstObj as Readonly<Record<string, StaticAspectJsonValue>>)["redactResponse"] === false
        ) {
          intrinsicMeta = { ...builtin, effectKind: "observer" };
        }
      }
      return {
        name,
        expression: nodeText(element),
        importModule: builtinFactoryImport.moduleSpecifier,
        factoryArgs,
        ...intrinsicMeta,
      };
    }

    if (!factoryDeclaration) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-aspect-reference",
        message: `${owner} 调用了 '${callee.text}(...)'，但它不是可静态解析的参数化切面工厂`,
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        suggestion: "参数化切面必须调用由 defineStaticAspectFactory、导出函数或 @supacloud/app 内置切面工厂定义的静态符号。",
        errorCode: "SC4011",
        docsUrl: "https://supacloud.dev/errors/SC4011",
      });
      return undefined;
    }

    const name = ts.isFunctionDeclaration(factoryDeclaration)
      ? factoryDeclaration.name?.text
      : ts.isVariableDeclaration(factoryDeclaration)
        ? variableName(factoryDeclaration)
        : undefined;
    if (!name) return undefined;
    const declaredFile = factoryDeclaration.getSourceFile().fileName;
    const projectLocal = isProjectSourcePath(declaredFile, ctx.rootDir);
    const importModule = projectLocal ? undefined : await importModuleOf(callee, ctx);
    let intrinsicMeta = await extractStaticAspectMetadataFromDeclarationOrExpression(factoryDeclaration, {
      projectRoot,
      resolveTokenName: (tokExpr) => tokenText(tokExpr, ctx),
      factoryArgs,
    });
    if (Object.keys(intrinsicMeta).length === 0 && importModule?.startsWith("@supacloud/app")) {
      const builtin = BUILTIN_ASPECT_INTRINSIC_META[name];
      if (builtin) {
        const firstObj = factoryArgs[0];
        const redactFalse =
          (name === "createRedactionAspect" || name === "createCompiledRedactorAspect")
          && firstObj !== null
          && firstObj !== undefined
          && typeof firstObj === "object"
          && !Array.isArray(firstObj)
          && (firstObj as Readonly<Record<string, StaticAspectJsonValue>>)["redactResponse"] === false;
        intrinsicMeta = redactFalse ? { ...builtin, effectKind: "observer" } : { ...builtin };
      }
    }
    return {
      ...(projectLocal ? { file: sourcePath(ctx.rootDir, declaredFile) } : {}),
      name,
      expression: nodeText(element),
      ...(projectLocal ? { importPath: modulePath(ctx.rootDir, declaredFile) } : {}),
      ...(importModule === undefined ? {} : { importModule }),
      factoryArgs,
      ...intrinsicMeta,
    };
  }

  ctx.diagnostics.push({
    severity: "error",
    code: "dynamic-aspect-reference",
    message: `${owner} 的 aspects 只能包含显式的静态切面标识符或静态字面量参数化切面调用，无法静态编译 '${nodeText(rawElement)}'`,
    file: sourcePath(ctx.rootDir, rawElement.getSourceFile().fileName),
    line: lineOf(rawElement),
    suggestion: "将静态 aspect 标识符或编译期字面量切面工厂调用写入数组，例如 aspects: [auditAspect, timeoutFactory({ budgetMs: 250 })]。",
    errorCode: "SC4010",
    docsUrl: "https://supacloud.dev/errors/SC4010",
  });
  return undefined;
}

export async function parseAspectRefs(
  expression: Expression | undefined,
  ctx: AnalysisContext,
  owner: string,
): Promise<AspectRefNode[]> {
  if (!expression) return [];
  if (!ts.isArrayLiteralExpression(expression)) {
    ctx.diagnostics.push({
      severity: "error",
      code: "dynamic-aspect-reference",
      message: `${owner} 的 aspects 必须是显式数组字面量，并且每一项必须是可解析的函数引用`,
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
      suggestion: "使用 aspects: [auditAspect, transactionAspect]，不要使用变量、动态调用表达式或字符串 pointcut。",
      errorCode: "SC4010",
      docsUrl: "https://supacloud.dev/errors/SC4010",
    });
    return [];
  }

  const refs: AspectRefNode[] = [];
  for (const element of expression.elements) {
    if (ts.isSpreadElement(element)) {
      ctx.diagnostics.push({
        severity: "error",
        code: "dynamic-aspect-reference",
        message: `${owner} 的 aspects 只能包含显式的函数标识符引用或静态字面量参数化切面调用，无法静态编译 '${nodeText(element)}'`,
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        suggestion: "将 aspect 直接写入数组，例如 aspects: [auditAspect]。",
        errorCode: "SC4010",
        docsUrl: "https://supacloud.dev/errors/SC4010",
      });
      continue;
    }
    const parsed = await parseSingleAspectElement(element, ctx, owner);
    if (parsed) refs.push(parsed);
  }
  return refs;
}

/**
 * Walks the `extends` heritage chain of a `@Controller`, `@Command`, or `@Job` class
 * from furthest base ancestor to immediate parent, collecting static aspects marked
 * `inheritable: true` from base decorator options (`@Controller/@Command/@Job({ aspects })`)
 * or base `static readonly aspects = [...]` declarations (`declaredBy: "inherited"`).
 */
export async function collectInheritedClassAspects(
  cls: ClassDeclaration,
  ctx: AnalysisContext,
): Promise<AspectRefNode[]> {
  const ancestors: ClassDeclaration[] = [];
  const visited = new Set<ClassDeclaration>([cls]);
  let current: ClassDeclaration | undefined = cls;

  while (current?.heritageClauses) {
    let nextBase: ClassDeclaration | undefined;
    for (const clause of current.heritageClauses) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      const baseType = clause.types[0];
      if (!baseType) continue;
      let baseIdent: Identifier | undefined;
      if (ts.isExpressionWithTypeArguments(baseType)) {
        const baseExpr = unwrapForwardRef(baseType.expression);
        baseIdent = ts.isIdentifier(baseExpr)
          ? baseExpr
          : ts.isPropertyAccessExpression(baseExpr) && ts.isIdentifier(baseExpr.name)
            ? baseExpr.name
            : undefined;
      } else if (ts.isTypeReferenceNode(baseType)) {
        baseIdent = ts.isIdentifier(baseType.typeName)
          ? baseType.typeName
          : ts.isIdentifier(baseType.typeName.right)
            ? baseType.typeName.right
            : undefined;
      }
      if (!baseIdent) continue;
      const resolvedDecls = await resolveDeclaration(baseIdent, ctx);
      const foundCls = resolvedDecls.find(ts.isClassDeclaration)
        ?? ctx.classesByName.get(baseIdent.text)?.decl;
      if (foundCls && !visited.has(foundCls)) {
        visited.add(foundCls);
        nextBase = foundCls;
        break;
      }
    }
    if (!nextBase) break;
    ancestors.unshift(nextBase);
    current = nextBase;
  }

  if (ancestors.length === 0) return [];

  const inherited: AspectRefNode[] = [];
  for (const baseCls of ancestors) {
    const baseName = baseCls.name?.text ?? "<anonymous>";
    const candidateAspectExprs: Expression[] = [];

    for (const decName of ["Controller", "Command", "Job"] as const) {
      const dec = findDecorator(baseCls, decName);
      if (!dec) continue;
      const arg0 = decoratorArguments(dec)[0];
      if (arg0 && ts.isObjectLiteralExpression(arg0)) {
        const aspExpr = getProp(arg0, "aspects");
        if (aspExpr) candidateAspectExprs.push(aspExpr);
      }
    }

    for (const member of baseCls.members) {
      if (
        ts.isPropertyDeclaration(member)
        && (member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) ?? false)
        && member.name !== undefined
        && propertyName(member.name) === "aspects"
        && member.initializer !== undefined
      ) {
        candidateAspectExprs.push(member.initializer);
      }
    }

    for (const aspExpr of candidateAspectExprs) {
      const refs = await parseAspectRefs(aspExpr, ctx, `base class ${baseName}`);
      for (const ref of refs) {
        if (ref.inheritable === true) {
          inherited.push({
            ...ref,
            binding: "explicit",
            declaredBy: "inherited",
          });
        }
      }
    }
  }

  return inherited;
}

export function parseSkipAspects(
  expression: Expression | undefined,
  ctx: AnalysisContext,
  owner: string,
): AspectSkipNode[] {
  if (!expression) return [];
  if (!ts.isArrayLiteralExpression(expression)) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-skip-aspect",
      errorCode: "SC4059",
      docsUrl: "https://supacloud.dev/errors/SC4059",
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
      message: `${owner} 的 skipAspects 必须是静态数组字面量，每项必须包含字面量 name 和非空 reason`,
      suggestion: '使用 skipAspects: [{ name: "rateLimitAspect", reason: "liveness probe" }]。',
    });
    return [];
  }

  const skips: AspectSkipNode[] = [];
  for (const element of expression.elements) {
    if (ts.isSpreadElement(element) || !ts.isObjectLiteralExpression(element)) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-skip-aspect",
        errorCode: "SC4059",
        docsUrl: "https://supacloud.dev/errors/SC4059",
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        message: `${owner} 的 skipAspects 只能包含静态对象字面量 { name, reason }`,
        suggestion: '写明字面量 { name: "aspectName", reason: "explicit justification" }。',
      });
      continue;
    }
    const name = stringLiteralProp(element, "name")?.trim();
    const reason = stringLiteralProp(element, "reason")?.trim();
    if (!name || !reason) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-skip-aspect",
        errorCode: "SC4059",
        docsUrl: "https://supacloud.dev/errors/SC4059",
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        message: `${owner} 的 skipAspects 条目必须提供非空字面量 name 和 reason（禁止无理由跳过默认切面）`,
        suggestion: '补充非空字符串 reason，例如 reason: "healthcheck probe"。',
      });
      continue;
    }
    skips.push({
      name,
      reason,
      file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
      line: lineOf(element),
    });
  }
  return skips;
}

export function parseSuppressDiagnostics(
  expression: Expression | undefined,
  ctx: AnalysisContext,
  owner: string,
): DiagnosticSuppressionNode[] {
  if (!expression) return [];
  const suppressionMeta = COMPILER_DIAGNOSTIC_CODES["invalid-or-stale-diagnostic-suppression"];
  if (!ts.isArrayLiteralExpression(expression)) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-or-stale-diagnostic-suppression",
      ...(suppressionMeta ? { errorCode: suppressionMeta.code, docsUrl: suppressionMeta.docsUrl } : {}),
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
      message: `${owner} 的 suppressDiagnostics 必须是静态数组字面量 [{ code, reason }]`,
      suggestion: '使用 suppressDiagnostics: [{ code: "SC4249", reason: "explicit justification" }]。',
    });
    return [];
  }

  const suppressions: DiagnosticSuppressionNode[] = [];
  for (const element of expression.elements) {
    if (ts.isSpreadElement(element) || !ts.isObjectLiteralExpression(element)) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-or-stale-diagnostic-suppression",
        ...(suppressionMeta ? { errorCode: suppressionMeta.code, docsUrl: suppressionMeta.docsUrl } : {}),
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        message: `${owner} 的 suppressDiagnostics 只能包含静态对象字面量 { code, reason }`,
        suggestion: '写明字面量 { code: "SC4249", reason: "explicit justification" }。',
      });
      continue;
    }
    const codeRaw = stringLiteralProp(element, "code");
    const reasonRaw = stringLiteralProp(element, "reason");
    const targetPropExpr = getProp(element, "target");
    const targetRaw = stringLiteralProp(element, "target");
    if (codeRaw === undefined || reasonRaw === undefined || (targetPropExpr !== undefined && targetRaw === undefined)) {
      ctx.diagnostics.push({
        severity: "error",
        code: "invalid-or-stale-diagnostic-suppression",
        ...(suppressionMeta ? { errorCode: suppressionMeta.code, docsUrl: suppressionMeta.docsUrl } : {}),
        file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
        line: lineOf(element),
        message: `${owner} 的 suppressDiagnostics 条目必须提供静态字符串字面量 code、reason（以及可选的静态字符串 target）`,
        suggestion: '补充静态字符串字面量 code、非空审计说明 reason，若配置 target 也必须是静态字符串字面量。',
      });
      continue;
    }
    suppressions.push({
      code: codeRaw,
      reason: reasonRaw,
      ...(targetRaw !== undefined ? { target: targetRaw } : {}),
      file: sourcePath(ctx.rootDir, element.getSourceFile().fileName),
      line: lineOf(element),
    });
  }
  return suppressions;
}

const ALLOWED_INLINE_CONTRACT_KEYS = new Set([
  "path", "phase", "required", "notEmpty", "trimmed", "minLength", "maxLength",
  "min", "max", "exclusiveMin", "exclusiveMax", "multipleOf", "integer", "positive", "nonNegative",
  "email", "uuid", "url", "phone", "luhn", "isoDateTime", "uniqueItems", "pattern", "oneOf", "notOneOf",
  "lessThanField", "lessThanOrEqualField", "greaterThanField", "greaterThanOrEqualField",
  "equalsField", "notEqualsField", "when", "message",
]);

export async function parseInlineContracts(
  expression: Expression | undefined,
  ctx: AnalysisContext,
  owner: string,
): Promise<import("./contract-codegen").ContractFieldRuleSpec[]> {
  if (!expression) return [];
  const invalidMeta = COMPILER_DIAGNOSTIC_CODES["contract-invalid-rule"];
  const reportInvalid = (node: ts.Node, message: string): void => {
    ctx.diagnostics.push({
      severity: "error",
      code: "contract-invalid-rule",
      ...(invalidMeta ? { errorCode: invalidMeta.code, docsUrl: invalidMeta.docsUrl } : {}),
      file: sourcePath(ctx.rootDir, node.getSourceFile().fileName),
      line: lineOf(node),
      message,
      suggestion: 'Use static object literals [{ path: "amount", required: true, positive: true }] on contracts.',
    });
  };
  if (!ts.isArrayLiteralExpression(expression)) {
    reportInvalid(expression, `${owner} 的 contracts 必须是静态数组字面量`);
    return [];
  }
  const out: import("./contract-codegen").ContractFieldRuleSpec[] = [];
  for (const el of expression.elements) {
    if (ts.isSpreadElement(el) || !ts.isObjectLiteralExpression(el)) {
      reportInvalid(el, `${owner} 的 contracts 条目必须是静态对象字面量`);
      continue;
    }
    const parsed = await extractStaticAspectJsonLiteral(el);
    if (!parsed.ok || parsed.value === null || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
      reportInvalid(el, `${owner} 的 contracts 条目必须完全由编译期静态字面量组成`);
      continue;
    }
    const rec = parsed.value as Readonly<Record<string, StaticAspectJsonValue>>;
    const unknownKey = Object.keys(rec).find((k) => !ALLOWED_INLINE_CONTRACT_KEYS.has(k));
    if (unknownKey) {
      reportInvalid(el, `${owner} 的 contracts 条目包含不支持的属性 "${unknownKey}"`);
      continue;
    }
    const pathVal = rec["path"];
    if (typeof pathVal !== "string" || pathVal.trim().length === 0) {
      reportInvalid(el, `${owner} 的 contracts 条目必须提供非空字符串字面量 path`);
      continue;
    }
    const phaseVal = rec["phase"];
    if (phaseVal !== undefined && phaseVal !== "precondition" && phaseVal !== "postcondition") {
      reportInvalid(el, `${owner} 的 contracts 条目 phase 仅支持 "precondition" | "postcondition"`);
      continue;
    }
    out.push(rec as unknown as import("./contract-codegen").ContractFieldRuleSpec);
  }
  return out;
}

const VALID_CODE_METRICS_KEYS = [
  "maxModuleLinesOfCode",
  "maxControllerLinesOfCode",
  "maxHandlerLinesOfCode",
  "maxCommandLinesOfCode",
  "maxJobLinesOfCode",
  "maxHandlerStatements",
  "maxCommandStatements",
  "maxJobStatements",
  "maxCyclomaticComplexity",
  "maxHandlerParameters",
  "maxConstructorDeps",
] as const;

export function parseCodeMetricsThresholdsAst(
  expr: ts.Expression,
  ctx: AnalysisContext,
  label: string,
): CodeMetricsThresholdsConfig | null {
  const dynMeta = COMPILER_DIAGNOSTIC_CODES["dynamic-aspect-reference"];
  const reportInvalid = (node: ts.Node, message: string): null => {
    ctx.diagnostics.push({
      severity: "error",
      code: "dynamic-aspect-reference",
      ...(dynMeta ? { errorCode: dynMeta.code, docsUrl: dynMeta.docsUrl } : {}),
      file: sourcePath(ctx.rootDir, node.getSourceFile().fileName),
      line: lineOf(node),
      message,
    });
    return null;
  };
  if (
    !ts.isObjectLiteralExpression(expr)
    || expr.properties.some(
      (prop) =>
        !ts.isPropertyAssignment(prop)
        || ts.isComputedPropertyName(prop.name)
        || !(VALID_CODE_METRICS_KEYS as readonly string[]).includes(propertyName(prop.name)),
    )
  ) {
    return reportInvalid(expr, `${label} 必须是仅包含合法静态阈值字段的对象字面量`);
  }
  const out: Record<string, number> = {};
  for (const key of VALID_CODE_METRICS_KEYS) {
    const valExpr = getProp(expr, key);
    if (!valExpr) continue;
    if (!ts.isNumericLiteral(valExpr)) {
      return reportInvalid(valExpr, `${label}.${key} 必须是正整数字面量`);
    }
    const num = Number(valExpr.text);
    if (!Number.isInteger(num) || num < 1) {
      return reportInvalid(valExpr, `${label}.${key} 必须是 >= 1 的正整数字面量`);
    }
    out[key] = num;
  }
  if (Object.keys(out).length === 0) {
    return reportInvalid(expr, `${label} 至少需要声明一项度量阈值`);
  }
  return out as CodeMetricsThresholdsConfig;
}

const CONTROLLER_FABRIC_HTTP_METHODS = new Set<RouteNode["method"]>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

function normalizeRelativeFabricFrom(
  rawFrom: string,
  declaringFileAbs: string,
  rootDir: string,
): string {
  if (!rawFrom.startsWith("./") && !rawFrom.startsWith("../")) {
    return rawFrom;
  }
  const baseDir = dirname(declaringFileAbs);
  for (const suffix of ["", ".ts", ".mts", ".js", ".mjs", "/index.ts", "/index.mts", "/index.js"]) {
    const candidate = resolvePath(baseDir, `${rawFrom}${suffix}`);
    if (existsSync(candidate) && isProjectSourcePath(candidate, rootDir)) {
      return `./${sourcePath(rootDir, candidate)}`;
    }
  }
  return rawFrom;
}

export async function parseControllerFabric(
  input: Expression | undefined,
  controllerClassName: string,
  controllerFileAbs: string,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<ControllerFabricNode | undefined> {
  if (!input || seen.has(input)) return undefined;
  seen.add(input);

  if (ts.isAsExpression(input) || ts.isSatisfiesExpression(input) || ts.isParenthesizedExpression(input)) {
    return await parseControllerFabric(input.expression, controllerClassName, controllerFileAbs, ctx, seen);
  }
  if (ts.isIdentifier(input)) {
    const resolved = (await resolveDeclaration(input, ctx))[0];
    const decl = (resolved && ts.isVariableDeclaration(resolved) ? resolved : undefined)
      ?? ctx.variablesByName.get(input.text);
    if (
      decl
      && ts.isVariableDeclaration(decl)
      && ts.isVariableDeclarationList(decl.parent)
      && (decl.parent.flags & ts.NodeFlags.Const) !== 0
      && decl.initializer
    ) {
      return await parseControllerFabric(
        decl.initializer,
        controllerClassName,
        decl.getSourceFile().fileName,
        ctx,
        seen,
      );
    }
  }
  if (ts.isCallExpression(input)) {
    const calleeName = nodeText(input.expression).split(".").pop();
    if (calleeName === "defineControllerFabric" && input.arguments[0]) {
      return await parseControllerFabric(input.arguments[0], controllerClassName, controllerFileAbs, ctx, seen);
    }
  }

  const dynMeta = COMPILER_DIAGNOSTIC_CODES["dynamic-aspect-reference"];
  const reportInvalid = (node: ts.Node, message: string, suggestion?: string): undefined => {
    ctx.diagnostics.push({
      severity: "error",
      code: "dynamic-aspect-reference",
      ...(dynMeta ? { errorCode: dynMeta.code, docsUrl: dynMeta.docsUrl } : {}),
      file: sourcePath(ctx.rootDir, node.getSourceFile().fileName),
      line: lineOf(node),
      message,
      ...(suggestion ? { suggestion } : {}),
    });
    return undefined;
  };

  if (
    !ts.isObjectLiteralExpression(input)
    || input.properties.some(
      (prop) =>
        !ts.isPropertyAssignment(prop)
        || ts.isComputedPropertyName(prop.name)
        || !["verify", "weave"].includes(propertyName(prop.name)),
    )
  ) {
    return reportInvalid(
      input,
      `controller ${controllerClassName} 的 fabric 必须是仅包含静态属性 verify、weave 的对象字面量（或 defineControllerFabric(...) 常量）`,
      "使用 defineControllerFabric({ verify: { ... }, weave: [...] }) 声明控制器内聚 TypeFabric。",
    );
  }

  const readNonEmptyStringArray = (obj: ObjectLiteralExpression, key: string, label: string): string[] | undefined | null => {
    const expr = getProp(obj, key);
    if (!expr) return undefined;
    if (!ts.isArrayLiteralExpression(expr) || expr.elements.length === 0) {
      reportInvalid(expr, `${label}.${key} 必须是非空静态字符串数组`);
      return null;
    }
    const items: string[] = [];
    for (const el of expr.elements) {
      if (!ts.isStringLiteral(el) || !el.text.trim()) {
        reportInvalid(el, `${label}.${key} 只能包含非空字符串字面量`);
        return null;
      }
      items.push(el.text.trim());
    }
    return items;
  };

  const parseAspectSpecOrRef = async (
    aspectExpr: ts.Expression,
    label: string,
  ): Promise<StaticAspectRefSpec | undefined> => {
    if (ts.isObjectLiteralExpression(aspectExpr)) {
      if (
        aspectExpr.properties.some(
          (prop) =>
            !ts.isPropertyAssignment(prop)
            || ts.isComputedPropertyName(prop.name)
            || !["name", "from", "args"].includes(propertyName(prop.name)),
        )
      ) {
        return reportInvalid(aspectExpr, `${label} 对象仅支持静态属性 name、from 与可选 args`);
      }
      const specName = stringLiteralProp(aspectExpr, "name")?.trim();
      const specFromRaw = stringLiteralProp(aspectExpr, "from")?.trim();
      if (!specName || !specFromRaw) {
        return reportInvalid(aspectExpr, `${label} 需要非空字符串字面量 name 和 from`);
      }
      const specFrom = normalizeRelativeFabricFrom(specFromRaw, controllerFileAbs, ctx.rootDir);
      let args: StaticAspectJsonValue[] | undefined;
      const argsExpr = getProp(aspectExpr, "args");
      if (argsExpr) {
        if (!ts.isArrayLiteralExpression(argsExpr)) {
          return reportInvalid(argsExpr, `${label}.args 必须是编译期静态 JSON 数组字面量`);
        }
        args = [];
        for (const el of argsExpr.elements) {
          if (ts.isSpreadElement(el)) {
            return reportInvalid(el, `${label}.args 禁止使用展开表达式`);
          }
          const parsedArg = await extractStaticAspectJsonLiteral(el);
          if (!parsedArg.ok) {
            return reportInvalid(el, `${label}.args 包含非静态 JSON 字面量 (${parsedArg.reason})`);
          }
          args.push(parsedArg.value);
        }
      }
      return {
        name: specName,
        from: specFrom,
        ...(args !== undefined ? { args } : {}),
      };
    }
    const parsedRef = await parseSingleAspectElement(aspectExpr, ctx, label);
    if (!parsedRef) return undefined;
    const from = parsedRef.importModule ?? (parsedRef.file ? `./${parsedRef.file}` : undefined);
    if (!from) {
      return reportInvalid(aspectExpr, `${label} 无法解析切面来源路径`);
    }
    return {
      name: parsedRef.name,
      from,
      ...(parsedRef.factoryArgs !== undefined ? { args: parsedRef.factoryArgs } : {}),
    };
  };

  let verify: ControllerFabricVerifyNode | undefined;
  const verifyExpr = getProp(input, "verify");
  if (verifyExpr) {
    if (
      !ts.isObjectLiteralExpression(verifyExpr)
      || verifyExpr.properties.some(
        (prop) =>
          !ts.isPropertyAssignment(prop)
          || ts.isComputedPropertyName(prop.name)
          || ![
            "forbidControllerWriteSql", "forbidUnguardedMutationRoute", "forbidSyncHeavyMedia",
            "forbidLegacyAotPackages", "requireMonomorphicAotShapes", "requireRouteAuthzAspect",
            "routeMethods", "requireOperationAspects", "codeMetrics", "syntaxPatterns",
            "requireImplements", "requireExtends", "severity", "message",
          ].includes(propertyName(prop.name)),
      )
    ) {
      return reportInvalid(verifyExpr, `controller ${controllerClassName} 的 fabric.verify 包含不支持或动态的属性`);
    }
    const severityRaw = stringLiteralProp(verifyExpr, "severity");
    if (getProp(verifyExpr, "severity") && severityRaw !== "error" && severityRaw !== "warn") {
      return reportInvalid(getProp(verifyExpr, "severity")!, `controller ${controllerClassName} 的 fabric.verify.severity 必须是 "error" 或 "warn"`);
    }
    for (const bKey of [
      "forbidControllerWriteSql",
      "forbidUnguardedMutationRoute",
      "forbidSyncHeavyMedia",
      "forbidLegacyAotPackages",
      "requireMonomorphicAotShapes",
      "requireRouteAuthzAspect",
    ] as const) {
      if (getProp(verifyExpr, bKey) !== undefined && booleanProp(verifyExpr, bKey) === undefined) {
        return reportInvalid(getProp(verifyExpr, bKey)!, `controller ${controllerClassName} 的 fabric.verify.${bKey} 必须是布尔字面量`);
      }
    }
    const rawRouteMethods = readNonEmptyStringArray(verifyExpr, "routeMethods", `controller ${controllerClassName} fabric.verify`);
    if (rawRouteMethods === null) return undefined;
    if (rawRouteMethods && rawRouteMethods.some((m) => !CONTROLLER_FABRIC_HTTP_METHODS.has(m as RouteNode["method"]))) {
      return reportInvalid(getProp(verifyExpr, "routeMethods")!, `controller ${controllerClassName} fabric.verify.routeMethods 仅支持合法大写 HTTP 方法`);
    }
    let requireOperationAspects: ControllerFabricVerifyNode["requireOperationAspects"];
    const roaExpr = getProp(verifyExpr, "requireOperationAspects");
    if (roaExpr) {
      if (!ts.isArrayLiteralExpression(roaExpr) || roaExpr.elements.length === 0) {
        return reportInvalid(roaExpr, `controller ${controllerClassName} fabric.verify.requireOperationAspects 必须是非空静态数组`);
      }
      const list: NonNullable<ControllerFabricVerifyNode["requireOperationAspects"]>[number][] = [];
      for (const [idx, el] of roaExpr.elements.entries()) {
        const rLabel = `controller ${controllerClassName} fabric.verify.requireOperationAspects[${idx}]`;
        if (
          !ts.isObjectLiteralExpression(el)
          || el.properties.some(
            (prop) =>
              !ts.isPropertyAssignment(prop)
              || ts.isComputedPropertyName(prop.name)
              || !["methods", "requireAspects", "requireRoles", "skipPublicRoutes", "exemptCommandBoundRoutes"].includes(propertyName(prop.name)),
          )
        ) {
          return reportInvalid(el, `${rLabel} 必须是静态对象字面量`);
        }
        const methods = readNonEmptyStringArray(el, "methods", rLabel);
        if (methods === null) return undefined;
        if (methods && methods.some((m) => !CONTROLLER_FABRIC_HTTP_METHODS.has(m as RouteNode["method"]))) {
          return reportInvalid(getProp(el, "methods")!, `${rLabel}.methods 仅支持合法大写 HTTP 方法`);
        }
        const requireAspects = readNonEmptyStringArray(el, "requireAspects", rLabel);
        if (requireAspects === null) return undefined;
        const rawRoles = readNonEmptyStringArray(el, "requireRoles", rLabel);
        if (rawRoles === null) return undefined;
        const requireRoles = rawRoles?.filter((r): r is AspectSemanticRole =>
          ["telemetry", "backpressure", "read-cache", "redaction", "timeout", "authz", "contract", "custom"].includes(r),
        );
        const skipPublicRoutes = booleanProp(el, "skipPublicRoutes");
        const exemptCommandBoundRoutes = booleanProp(el, "exemptCommandBoundRoutes");
        list.push({
          ...(methods ? { methods: methods as RouteNode["method"][] } : {}),
          ...(requireAspects ? { requireAspects } : {}),
          ...(requireRoles && requireRoles.length > 0 ? { requireRoles } : {}),
          ...(skipPublicRoutes !== undefined ? { skipPublicRoutes } : {}),
          ...(exemptCommandBoundRoutes !== undefined ? { exemptCommandBoundRoutes } : {}),
        });
      }
      requireOperationAspects = list;
    }
    const cmExpr = getProp(verifyExpr, "codeMetrics");
    const codeMetrics = cmExpr
      ? parseCodeMetricsThresholdsAst(cmExpr, ctx, `controller ${controllerClassName} fabric.verify.codeMetrics`)
      : undefined;
    if (cmExpr && codeMetrics === null) return undefined;
    const spExpr = getProp(verifyExpr, "syntaxPatterns");
    const syntaxPatterns = spExpr
      ? parseSyntaxPatternsAst(spExpr, (n, msg) => { reportInvalid(n, msg); }, `controller ${controllerClassName} fabric.verify`)
      : undefined;
    if (spExpr && syntaxPatterns === null) return undefined;
    const requireImplements = readNonEmptyStringArray(verifyExpr, "requireImplements", `controller ${controllerClassName} fabric.verify`);
    if (requireImplements === null) return undefined;
    const requireExtends = readNonEmptyStringArray(verifyExpr, "requireExtends", `controller ${controllerClassName} fabric.verify`);
    if (requireExtends === null) return undefined;
    const message = stringLiteralProp(verifyExpr, "message")?.trim();
    const forbidControllerWriteSql = booleanProp(verifyExpr, "forbidControllerWriteSql");
    const forbidUnguardedMutationRoute = booleanProp(verifyExpr, "forbidUnguardedMutationRoute");
    const forbidSyncHeavyMedia = booleanProp(verifyExpr, "forbidSyncHeavyMedia");
    const forbidLegacyAotPackages = booleanProp(verifyExpr, "forbidLegacyAotPackages");
    const requireMonomorphicAotShapes = booleanProp(verifyExpr, "requireMonomorphicAotShapes");
    const requireRouteAuthzAspect = booleanProp(verifyExpr, "requireRouteAuthzAspect");
    verify = {
      ...(forbidControllerWriteSql !== undefined ? { forbidControllerWriteSql } : {}),
      ...(forbidUnguardedMutationRoute !== undefined ? { forbidUnguardedMutationRoute } : {}),
      ...(forbidSyncHeavyMedia !== undefined ? { forbidSyncHeavyMedia } : {}),
      ...(forbidLegacyAotPackages !== undefined ? { forbidLegacyAotPackages } : {}),
      ...(requireMonomorphicAotShapes !== undefined ? { requireMonomorphicAotShapes } : {}),
      ...(requireRouteAuthzAspect !== undefined ? { requireRouteAuthzAspect } : {}),
      ...(rawRouteMethods ? { routeMethods: rawRouteMethods as RouteNode["method"][] } : {}),
      ...(requireOperationAspects ? { requireOperationAspects } : {}),
      ...(codeMetrics ? { codeMetrics } : {}),
      ...(syntaxPatterns ? { syntaxPatterns } : {}),
      ...(requireImplements ? { requireImplements } : {}),
      ...(requireExtends ? { requireExtends } : {}),
      ...(severityRaw === "error" || severityRaw === "warn" ? { severity: severityRaw } : {}),
      ...(message ? { message } : {}),
    };
  }

  let weave: ControllerFabricWeaveNode[] | undefined;
  const weaveExpr = getProp(input, "weave");
  if (weaveExpr) {
    if (!ts.isArrayLiteralExpression(weaveExpr) || weaveExpr.elements.length === 0) {
      return reportInvalid(weaveExpr, `controller ${controllerClassName} 的 fabric.weave 必须是非空静态数组`);
    }
    weave = [];
    for (const [wIdx, rawEntry] of weaveExpr.elements.entries()) {
      const label = `controller ${controllerClassName} fabric.weave[${wIdx}]`;
      if (
        !ts.isObjectLiteralExpression(rawEntry)
        || rawEntry.properties.some(
          (prop) =>
            !ts.isPropertyAssignment(prop)
            || ts.isComputedPropertyName(prop.name)
            || ![
              "id",
              "aspect",
              "operations",
              "excludeOperations",
              "httpMethods",
              "pathPrefixes",
              "auth",
              "streaming",
              "ifEligible",
              "before",
              "after",
              "eligibility",
              "requires",
              "conflictsWith",
              "requireTargetContract",
            ].includes(propertyName(prop.name)),
        )
      ) {
        return reportInvalid(rawEntry, `${label} 必须是静态对象字面量`);
      }
      const idRaw = stringLiteralProp(rawEntry, "id")?.trim();
      if (getProp(rawEntry, "id") && !idRaw) {
        return reportInvalid(getProp(rawEntry, "id")!, `${label}.id 必须是非空字符串字面量`);
      }
      const aspectExpr = getProp(rawEntry, "aspect");
      if (!aspectExpr) {
        return reportInvalid(rawEntry, `${label} 缺少必填属性 aspect`);
      }
      const aspectSpec = await parseAspectSpecOrRef(aspectExpr, `${label}.aspect`);
      if (!aspectSpec) return undefined;

      const operations = readNonEmptyStringArray(rawEntry, "operations", label);
      if (operations === null) return undefined;
      const excludeOperations = readNonEmptyStringArray(rawEntry, "excludeOperations", label);
      if (excludeOperations === null) return undefined;
      const rawHttpMethods = readNonEmptyStringArray(rawEntry, "httpMethods", label);
      if (rawHttpMethods === null) return undefined;
      if (rawHttpMethods && rawHttpMethods.some((m) => !CONTROLLER_FABRIC_HTTP_METHODS.has(m as RouteNode["method"]))) {
        return reportInvalid(getProp(rawEntry, "httpMethods")!, `${label}.httpMethods 仅支持合法大写 HTTP 方法`);
      }
      const pathPrefixes = readNonEmptyStringArray(rawEntry, "pathPrefixes", label);
      if (pathPrefixes === null) return undefined;
      if (pathPrefixes && pathPrefixes.some((p) => !p.startsWith("/"))) {
        return reportInvalid(getProp(rawEntry, "pathPrefixes")!, `${label}.pathPrefixes 必须以 "/" 开头`);
      }
      const rawAuth = readNonEmptyStringArray(rawEntry, "auth", label);
      if (rawAuth === null) return undefined;
      if (rawAuth && rawAuth.some((a) => a !== "public" && a !== "authenticated" && a !== "permission")) {
        return reportInvalid(getProp(rawEntry, "auth")!, `${label}.auth 仅支持 "public" | "authenticated" | "permission"`);
      }
      for (const boolKey of ["streaming", "ifEligible"] as const) {
        if (getProp(rawEntry, boolKey) !== undefined && booleanProp(rawEntry, boolKey) === undefined) {
          return reportInvalid(getProp(rawEntry, boolKey)!, `${label}.${boolKey} 必须是布尔字面量`);
        }
      }
      const streaming = booleanProp(rawEntry, "streaming");
      const ifEligible = booleanProp(rawEntry, "ifEligible");
      const before = readNonEmptyStringArray(rawEntry, "before", label);
      if (before === null) return undefined;
      const after = readNonEmptyStringArray(rawEntry, "after", label);
      if (after === null) return undefined;
      const conflictsWith = readNonEmptyStringArray(rawEntry, "conflictsWith", label);
      if (conflictsWith === null) return undefined;

      let eligibility: AspectEligibilityConfig | undefined;
      const eligExpr = getProp(rawEntry, "eligibility");
      if (eligExpr) {
        if (!ts.isObjectLiteralExpression(eligExpr)) {
          return reportInvalid(eligExpr, `${label}.eligibility 必须是静态对象字面量`);
        }
        const rawTargets = readNonEmptyStringArray(eligExpr, "allowedTargets", `${label}.eligibility`);
        if (rawTargets === null) return undefined;
        const allowedTargets = rawTargets?.filter((t): t is AspectPolicyTarget => t === "route" || t === "command" || t === "job");
        const rawMethods = readNonEmptyStringArray(eligExpr, "httpMethods", `${label}.eligibility`);
        if (rawMethods === null) return undefined;
        const eligHttpMethods = rawMethods?.filter((m): m is RouteNode["method"] => CONTROLLER_FABRIC_HTTP_METHODS.has(m as RouteNode["method"]));
        const readOnlyOnly = booleanProp(eligExpr, "readOnlyOnly");
        const forbidInsideTransaction = booleanProp(eligExpr, "forbidInsideTransaction");
        const requireIdempotency = booleanProp(eligExpr, "requireIdempotency");
        const requireAuth = booleanProp(eligExpr, "requireAuth");
        const forbidStreaming = booleanProp(eligExpr, "forbidStreaming");
        const rawAllowedAuth = readNonEmptyStringArray(eligExpr, "allowedAuth", `${label}.eligibility`);
        if (rawAllowedAuth === null) return undefined;
        const allowedAuth = rawAllowedAuth?.filter((a): a is RouteAuth => a === "public" || a === "authenticated" || a === "permission");
        const eligRequireTags = readNonEmptyStringArray(eligExpr, "requireModuleTags", `${label}.eligibility`);
        if (eligRequireTags === null) return undefined;
        const eligForbidTags = readNonEmptyStringArray(eligExpr, "forbidModuleTags", `${label}.eligibility`);
        if (eligForbidTags === null) return undefined;
        eligibility = {
          ...(allowedTargets && allowedTargets.length > 0 ? { allowedTargets } : {}),
          ...(eligHttpMethods && eligHttpMethods.length > 0 ? { httpMethods: eligHttpMethods } : {}),
          ...(readOnlyOnly !== undefined ? { readOnlyOnly } : {}),
          ...(forbidInsideTransaction !== undefined ? { forbidInsideTransaction } : {}),
          ...(requireIdempotency !== undefined ? { requireIdempotency } : {}),
          ...(requireAuth !== undefined ? { requireAuth } : {}),
          ...(forbidStreaming !== undefined ? { forbidStreaming } : {}),
          ...(allowedAuth && allowedAuth.length > 0 ? { allowedAuth } : {}),
          ...(eligRequireTags && eligRequireTags.length > 0 ? { requireModuleTags: eligRequireTags } : {}),
          ...(eligForbidTags && eligForbidTags.length > 0 ? { forbidModuleTags: eligForbidTags } : {}),
        };
      }

      let requires: StaticAspectRefSpec[] | undefined;
      const reqsExpr = getProp(rawEntry, "requires");
      if (reqsExpr) {
        if (!ts.isArrayLiteralExpression(reqsExpr) || reqsExpr.elements.length === 0) {
          return reportInvalid(reqsExpr, `${label}.requires 必须是非空静态数组`);
        }
        requires = [];
        for (const [rIdx, rEl] of reqsExpr.elements.entries()) {
          if (ts.isSpreadElement(rEl)) {
            return reportInvalid(rEl, `${label}.requires 禁止使用展开表达式`);
          }
          const reqSpec = await parseAspectSpecOrRef(rEl, `${label}.requires[${rIdx}]`);
          if (!reqSpec) return undefined;
          requires.push(reqSpec);
        }
      }

      let requireTargetContract: AspectTargetContractConfig | undefined;
      const contractExpr = getProp(rawEntry, "requireTargetContract");
      if (contractExpr) {
        if (!ts.isObjectLiteralExpression(contractExpr)) {
          return reportInvalid(contractExpr, `${label}.requireTargetContract 必须是静态对象字面量`);
        }
        const requireErrorMappings = booleanProp(contractExpr, "requireErrorMappings");
        const requireInputSchema = booleanProp(contractExpr, "requireInputSchema");
        const requireResponseSchema = booleanProp(contractExpr, "requireResponseSchema");
        const requireAudit = booleanProp(contractExpr, "requireAudit");
        const cRequireIdempotency = booleanProp(contractExpr, "requireIdempotency");
        const requireTransaction = booleanProp(contractExpr, "requireTransaction");
        const requireModuleTags = readNonEmptyStringArray(contractExpr, "requireModuleTags", `${label}.requireTargetContract`);
        if (requireModuleTags === null) return undefined;
        const forbidPublicAuth = booleanProp(contractExpr, "forbidPublicAuth");
        const requireCacheTags = booleanProp(contractExpr, "requireCacheTags");
        const cMsg = stringLiteralProp(contractExpr, "message")?.trim();
        requireTargetContract = {
          ...(requireErrorMappings !== undefined ? { requireErrorMappings } : {}),
          ...(requireInputSchema !== undefined ? { requireInputSchema } : {}),
          ...(requireResponseSchema !== undefined ? { requireResponseSchema } : {}),
          ...(requireAudit !== undefined ? { requireAudit } : {}),
          ...(cRequireIdempotency !== undefined ? { requireIdempotency: cRequireIdempotency } : {}),
          ...(requireTransaction !== undefined ? { requireTransaction } : {}),
          ...(requireModuleTags ? { requireModuleTags } : {}),
          ...(forbidPublicAuth !== undefined ? { forbidPublicAuth } : {}),
          ...(requireCacheTags !== undefined ? { requireCacheTags } : {}),
          ...(cMsg ? { message: cMsg } : {}),
        };
      }

      weave.push({
        ...(idRaw ? { id: idRaw } : {}),
        aspect: aspectSpec,
        ...(operations ? { operations } : {}),
        ...(excludeOperations ? { excludeOperations } : {}),
        ...(rawHttpMethods ? { httpMethods: rawHttpMethods as RouteNode["method"][] } : {}),
        ...(pathPrefixes ? { pathPrefixes } : {}),
        ...(rawAuth ? { auth: rawAuth as RouteAuth[] } : {}),
        ...(streaming !== undefined ? { streaming } : {}),
        ...(ifEligible !== undefined ? { ifEligible } : {}),
        ...(before ? { before } : {}),
        ...(after ? { after } : {}),
        ...(eligibility ? { eligibility } : {}),
        ...(requires ? { requires } : {}),
        ...(conflictsWith ? { conflictsWith } : {}),
        ...(requireTargetContract ? { requireTargetContract } : {}),
      });
    }
  }

  if (!verify && !weave) {
    return reportInvalid(
      input,
      `controller ${controllerClassName} 的 fabric 必须至少声明 verify 或 weave 之一`,
    );
  }

  return {
    ...(verify ? { verify } : {}),
    ...(weave ? { weave } : {}),
  };
}

export function booleanProp(obj: ObjectLiteralExpression, name: string): boolean | undefined {
  const expr = getProp(obj, name);
  if (!expr) return undefined;
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

export function parseScopeProp(obj: ObjectLiteralExpression): Scope | undefined {
  const scope = stringLiteralProp(obj, "scope");
  return scope && isScope(scope) ? scope : undefined;
}

export function parseBindingOptions(args: readonly Expression[], defaultName: string): {
  name: string;
  transform?: "number" | "boolean" | "string";
  default?: unknown;
} {
  let name = defaultName;
  let transform: "number" | "boolean" | "string" | undefined;
  let defaultValue: unknown;

  const first = args[0];
  const second = args[1];

  if (first && ts.isStringLiteral(first)) {
    name = first.text;
  } else if (first && ts.isObjectLiteralExpression(first)) {
    const nameProp = getProp(first, "name");
    if (nameProp && ts.isStringLiteral(nameProp)) {
      name = nameProp.text;
    }
    const trProp = getProp(first, "transform");
    if (trProp && ts.isStringLiteral(trProp)) {
      const val = trProp.text;
      if (val === "number" || val === "boolean" || val === "string") {
        transform = val;
      }
    }
    const defProp = getProp(first, "default");
    if (defProp) {
      defaultValue = parseLiteralValue(defProp);
    }
  }

  if (second && ts.isObjectLiteralExpression(second)) {
    const trProp = getProp(second, "transform");
    if (trProp && ts.isStringLiteral(trProp)) {
      const val = trProp.text;
      if (val === "number" || val === "boolean" || val === "string") {
        transform = val;
      }
    }
    const defProp = getProp(second, "default");
    if (defProp) {
      defaultValue = parseLiteralValue(defProp);
    }
  }

  return { name, ...(transform ? { transform } : {}), default: defaultValue };
}

export function parseLiteralValue(node: AstNode): unknown {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map(parseLiteralValue);
  }
  if (ts.isObjectLiteralExpression(node)) {
    return parseObjectLiteralValues(node);
  }
  return undefined;
}

export function parseObjectLiteralValues(obj: ObjectLiteralExpression): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = propertyName(prop.name);
      const init = prop.initializer;
      if (init) {
        result[name] = parseLiteralValue(init);
      }
    }
  }
  return result;
}

/** Absolute path -> posix-style module path relative to rootDir without extension (for import generation). */
export function modulePath(rootDir: string, absFile: string): string {
  return sourcePath(rootDir, absFile).replace(/\.(ts|tsx|js|mts|cts)$/, "");
}

/** Absolute path -> posix-style source file path relative to rootDir (keeping extension, for diagnostic location). */
export function sourcePath(rootDir: string, absFile: string): string {
  return relative(rootDir, absFile).split(sep).join("/");
}

/** Strip syntax-only wrappers; never evaluate arbitrary resource expressions. */
export function unwrapInfraResourceExpression(value: Expression): Expression {
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)
    || ts.isTypeAssertion(value) || ts.isSatisfiesExpression(value)
    || ts.isNonNullExpression(value)) {
    value = value.expression;
  }
  return value;
}

/** A present but unsupported declaration must not look like an omitted field. */
export function infraResourceProp(obj: ObjectLiteralExpression, name: "resources" | "uses", ctx: AnalysisContext): Expression | undefined {
  const members = obj.properties.filter((member) => "name" in member && member.name && propertyName(member.name) === name);
  if (members.length === 0) return undefined;
  const member = members[0]!;
  if (members.length !== 1 || !ts.isPropertyAssignment(member)
    || ts.isComputedPropertyName(member.name) || obj.properties.some(ts.isSpreadAssignment)) {
    pushResourceError(ctx, "unknown-resource", `${name} 必须是唯一、显式的静态属性，且不能被对象展开覆盖`,
      sourcePath(ctx.rootDir, obj.getSourceFile().fileName), lineOf(member),
      `使用 ${name}: [...]，不要使用简写属性、计算属性或对象展开。`);
    return undefined;
  }
  return member.initializer;
}

export function indexInfraResource(cls: ClassDeclaration, className: string, sf: SourceFile, ctx: AnalysisContext): void {
  const decorator = findDecorator(cls, "InfraResource");
  if (!decorator) return;
  const file = sourcePath(ctx.rootDir, sf.fileName);
  const line = lineOf(cls);
  const options = decoratorObjectArg(decorator);
  if (!options || options.properties.some((property) => !ts.isPropertyAssignment(property)
    || ts.isComputedPropertyName(property.name))
    || new Set(options.properties.map((property) => "name" in property && property.name && propertyName(property.name))).size !== options.properties.length) {
    pushResourceError(ctx, "invalid-resource-kind", "@InfraResource 需要静态的 { name, kind } 对象参数", file, line,
      "使用 @InfraResource({ name: \"orders-db\", kind: \"database\" })，不要使用对象展开或重复属性。");
    return;
  }
  const logicalName = stringLiteralProp(options, "name");
  const kindValue = stringLiteralProp(options, "kind");
  if (!logicalName || logicalName.trim().length === 0) {
    pushResourceError(ctx, "invalid-resource-kind", "@InfraResource 缺少非空 name", file, line,
      "为资源提供一个跨环境稳定的非空逻辑名称。");
    return;
  }
  if (!kindValue || !isInfraResourceKind(kindValue)) {
    pushResourceError(ctx, "invalid-resource-kind", `@InfraResource '${logicalName}' 的 kind 无效：${kindValue ?? "<missing>"}`,
      file, line, `kind 必须是 ${INFRA_RESOURCE_KINDS.join(" | ")} 之一。`);
    return;
  }
  const existing = ctx.infraResourceClasses.get(logicalName);
  if (existing && existing !== cls) {
    pushResourceError(ctx, "duplicate-resource", `资源逻辑名 '${logicalName}' 已被 ${existing.name?.text ?? "<anonymous>"} 声明`,
      file, line, "为每个逻辑资源保留一个声明类，或改用不同的 name。");
    return;
  }
  ctx.infraResourceClasses.set(logicalName, cls);
  ctx.infraResources.set(cls, {
    name: logicalName, kind: kindValue, className, file, line,
    importPath: modulePath(ctx.rootDir, sf.fileName),
  });
}

/** Resolve the actual declaration, not a project-global class-name fallback. */
export async function resolveInfraResourceRef(el: Expression, ctx: AnalysisContext, owner: string, file: string, line: number): Promise<string | undefined> {
  const unwrapped = unwrapInfraResourceExpression(unwrapForwardRef(unwrapInfraResourceExpression(el)));
  const identifier = ts.isIdentifier(unwrapped) ? unwrapped
    : ts.isPropertyAccessExpression(unwrapped) && ts.isIdentifier(unwrapped.name) ? unwrapped.name : undefined;
  let symbol = identifier ? (await ctx.checker.getSymbolAtLocation(identifier)) : undefined;
  const visited = new Set<TsSymbol>();
  while (symbol && (symbol.flags & ts.SymbolFlags.Alias) && !visited.has(symbol)) {
    visited.add(symbol);
    symbol = (await ctx.checker.getAliasedSymbol(symbol));
  }
  const declaration = (await ts.declarationsOf(symbol)).find(ts.isClassDeclaration);
  const resource = declaration ? ctx.infraResources.get(declaration) : undefined;
  if (!resource) {
    pushResourceError(ctx, "unknown-resource", `${owner} 引用的资源 '${nodeText(el)}' 未声明为 @InfraResource`,
      file, line, "引用实际声明了 @InfraResource({ name, kind }) 的类，不能依赖其他文件的同名类。");
    return undefined;
  }
  return resource.name;
}

export async function parseModuleInfraResources(value: Expression | undefined, ctx: AnalysisContext, owner: string, file: string, line: number): Promise<Set<string>> {
  const names = new Set<string>();
  if (!value) return names;
  const array = unwrapInfraResourceExpression(value);
  if (!ts.isArrayLiteralExpression(array)) {
    pushResourceError(ctx, "unknown-resource", `${owner} 的 resources 必须是静态数组`, file, line,
      "使用 resources: [ResourceClass]；省略该属性表示不声明资源。");
    return names;
  }
  for (const element of array.elements) {
    const resource = (await resolveInfraResourceRef(element, ctx, owner, file, lineOf(element)));
    if (resource) names.add(resource);
  }
  return names;
}

export async function parseInfraResourceUseRefs(value: Expression | undefined, ctx: AnalysisContext, owner: string, file: string, line: number): Promise<InfraResourceUseRef[]> {
  if (!value) return [];
  const array = unwrapInfraResourceExpression(value);
  if (!ts.isArrayLiteralExpression(array)) {
    pushResourceError(ctx, "unknown-resource", `${owner} 的 uses 必须是静态数组`, file, line,
      "使用 uses: [{ resource: ResourceClass, operations: [\"read\"] }]。");
    return [];
  }
  const uses = new Map<string, Set<InfraResourceOperation>>();
  for (const element of array.elements) {
    const entry = unwrapInfraResourceExpression(element);
    if (!ts.isObjectLiteralExpression(entry)
      || entry.properties.some((property) => !ts.isPropertyAssignment(property)
        || ts.isComputedPropertyName(property.name)
        || !["resource", "operations"].includes(propertyName(property.name)))
      || new Set(entry.properties.map((property) => "name" in property && property.name && propertyName(property.name))).size !== entry.properties.length) {
      pushResourceError(ctx, "unknown-resource", `${owner} 的 uses 项必须是显式的 { resource, operations } 对象`,
        file, lineOf(element), "使用显式属性，不要使用对象/数组展开、简写、计算属性或重复属性。");
      continue;
    }
    const resourceEl = getProp(entry, "resource");
    if (!resourceEl) {
      pushResourceError(ctx, "unknown-resource", `${owner} 的 uses 项缺少 resource`, file, lineOf(entry),
        "在该 uses 项中显式指定 resource: ResourceClass。");
      continue;
    }
    const resource = (await resolveInfraResourceRef(resourceEl, ctx, owner, file, lineOf(resourceEl)));
    if (!resource) continue;
    const operationsEl = getProp(entry, "operations");
    const operations = new Set<InfraResourceOperation>();
    if (operationsEl === undefined) {
      operations.add("read");
    } else {
      const operationArray = unwrapInfraResourceExpression(operationsEl);
      if (!ts.isArrayLiteralExpression(operationArray) || operationArray.elements.length === 0) {
        pushResourceError(ctx, "invalid-resource-operation", `${owner} 对资源 '${resource}' 的 operations 必须是非空静态数组`,
          file, lineOf(operationsEl), "仅省略 operations 时默认 read；显式填写时必须包含有效操作。");
        continue;
      }
      let invalid = false;
      for (const operationEl of operationArray.elements) {
        const operation = unwrapInfraResourceExpression(operationEl);
        if (!ts.isStringLiteral(operation) || !isInfraResourceOperation(operation.text)) {
          pushResourceError(ctx, "invalid-resource-operation", `${owner} 对资源 '${resource}' 声明了无效操作 '${nodeText(operationEl)}'`,
            file, lineOf(operationEl), `operations 只能包含字符串字面量 ${INFRA_RESOURCE_OPERATIONS.join(" | ")}。`);
          invalid = true;
          continue;
        }
        operations.add(operation.text);
      }
      if (invalid) continue;
    }
    const merged = uses.get(resource) ?? new Set<InfraResourceOperation>();
    for (const operation of operations) merged.add(operation);
    uses.set(resource, merged);
  }
  return [...uses.entries()].sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([resource, operations]) => ({ resource, operations: INFRA_RESOURCE_OPERATIONS.filter((operation) => operations.has(operation)) }));
}

export function rejectUndeclaredResourceUses(uses: InfraResourceUseRef[], declared: Set<string>, ctx: AnalysisContext, owner: string, file: string, line: number): void {
  for (const use of uses) {
    if (declared.has(use.resource)) continue;
    pushResourceError(ctx, "undeclared-resource-use", `${owner} 使用了模块未声明的资源 '${use.resource}'`,
      file, line, "在所属 @Module({ resources: [...] }) 中声明该资源；自动注册的 standalone command 同样受 root/app 模块约束。");
  }
}

export function pushResourceError(ctx: AnalysisContext, code: string, message: string, file: string, line: number, suggestion: string): void {
  ctx.diagnostics.push({ severity: "error", code, message, file, line, suggestion });
}


export function warn(
  ctx: AnalysisContext,
  code: string,
  message: string,
  file?: string,
  line?: number,
): void {
  ctx.diagnostics.push({
    severity: "warn", code, message,
    ...(file === undefined ? {} : { file }), ...(line === undefined ? {} : { line }),
  });
}

/**
 * Parses `@RequirePermission(permission, { domainType, resourceParam, staticDomainId, forbiddenCode })`
 * into static ReBAC operation contract metadata for compile-time validation & inspection.
 */
export function parseRequirePermissionDecorator(
  target: ts.ClassDeclaration | ts.MethodDeclaration,
  file: string,
): RebacOperationContractNode | undefined {
  const dec = decoratorsOf(target).find((d) => decoratorName(d) === "RequirePermission");
  if (!dec) return undefined;
  const args = decoratorArguments(dec);
  const permArg = args[0];
  let permission: string | undefined;
  let optsObj: ts.ObjectLiteralExpression | undefined;

  if (permArg && ts.isStringLiteral(permArg) && permArg.text.trim().length > 0) {
    permission = permArg.text.trim();
    const secondArg = args[1];
    if (secondArg && ts.isObjectLiteralExpression(secondArg)) {
      optsObj = secondArg;
    }
  } else if (permArg && ts.isObjectLiteralExpression(permArg)) {
    optsObj = permArg;
    permission = stringLiteralProp(optsObj, "permission")?.trim() || undefined;
  }

  const domainType = optsObj ? stringLiteralProp(optsObj, "domainType")?.trim() || undefined : undefined;
  const resourceParam = optsObj ? stringLiteralProp(optsObj, "resourceParam")?.trim() || undefined : undefined;
  const staticDomainId = optsObj ? stringLiteralProp(optsObj, "staticDomainId")?.trim() || undefined : undefined;
  const forbiddenCode = optsObj ? stringLiteralProp(optsObj, "forbiddenCode")?.trim() || undefined : undefined;

  return {
    ...(domainType !== undefined ? { domainType } : {}),
    ...(permission !== undefined ? { permission } : {}),
    ...(resourceParam !== undefined ? { resourceParam } : {}),
    ...(staticDomainId !== undefined ? { staticDomainId } : {}),
    ...(forbiddenCode !== undefined ? { forbiddenCode } : {}),
    source: "decorator",
    file,
    line: lineOf(target),
  };
}

export interface ExtractedClassHeritage {
  readonly extendsClass?: string;
  readonly extendsClasses?: string[];
  readonly implements?: string[];
}

function heritageTypeIdentifier(node: ts.ExpressionWithTypeArguments | ts.TypeReferenceNode): Identifier | undefined {
  if (ts.isExpressionWithTypeArguments(node)) {
    const expr = unwrapForwardRef(node.expression);
    if (ts.isIdentifier(expr)) return expr;
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) return expr.name;
    return undefined;
  }
  if (ts.isIdentifier(node.typeName)) return node.typeName;
  return ts.isIdentifier(node.typeName.right) ? node.typeName.right : undefined;
}

/**
 * Extracts transitive `extends` base class names and `implements` interface names
 * (including super-interfaces via `interface A extends B`) from a `ClassDeclaration`
 * with zero runtime reflection (`SC4252` & interface-targeted Fabric weaving).
 */
export async function extractClassHeritageContract(
  cls: ClassDeclaration,
  ctx: AnalysisContext,
): Promise<ExtractedClassHeritage> {
  const extendsSet = new Set<string>();
  const implementsSet = new Set<string>();
  let immediateBase: string | undefined;

  const visitedClasses = new Set<ClassDeclaration>();
  const visitedInterfaces = new Set<ts.InterfaceDeclaration>();

  const walkInterface = async (iface: ts.InterfaceDeclaration): Promise<void> => {
    if (visitedInterfaces.has(iface)) return;
    visitedInterfaces.add(iface);
    if (iface.name?.text) implementsSet.add(iface.name.text);
    if (!iface.heritageClauses) return;
    for (const clause of iface.heritageClauses) {
      for (const hType of clause.types) {
        const ident = heritageTypeIdentifier(hType);
        if (!ident) continue;
        implementsSet.add(ident.text);
        const decls = await resolveDeclaration(ident, ctx);
        for (const d of decls) {
          if (ts.isInterfaceDeclaration(d)) {
            await walkInterface(d);
          } else if (ts.isTypeAliasDeclaration(d) && d.name?.text) {
            implementsSet.add(d.name.text);
          }
        }
      }
    }
  };

  let current: ClassDeclaration | undefined = cls;
  while (current && !visitedClasses.has(current)) {
    visitedClasses.add(current);
    let nextBaseDecl: ClassDeclaration | undefined;
    if (current.heritageClauses) {
      for (const clause of current.heritageClauses) {
        if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
          const baseNode = clause.types[0];
          if (!baseNode) continue;
          const baseIdent = heritageTypeIdentifier(baseNode);
          if (!baseIdent) continue;
          const resolved = await resolveDeclaration(baseIdent, ctx);
          const foundCls = resolved.find(ts.isClassDeclaration)
            ?? ctx.classesByName.get(baseIdent.text)?.decl;
          const canonicalName = foundCls?.name?.text ?? baseIdent.text;
          if (current === cls && immediateBase === undefined) {
            immediateBase = canonicalName;
          }
          extendsSet.add(canonicalName);
          if (baseIdent.text !== canonicalName) extendsSet.add(baseIdent.text);
          if (foundCls && !visitedClasses.has(foundCls)) {
            nextBaseDecl = foundCls;
          }
        } else if (clause.token === ts.SyntaxKind.ImplementsKeyword) {
          for (const implNode of clause.types) {
            const implIdent = heritageTypeIdentifier(implNode);
            if (!implIdent) continue;
            implementsSet.add(implIdent.text);
            const resolved = await resolveDeclaration(implIdent, ctx);
            for (const d of resolved) {
              if (ts.isInterfaceDeclaration(d)) {
                await walkInterface(d);
              } else if (ts.isClassDeclaration(d) && d.name?.text) {
                implementsSet.add(d.name.text);
              } else if (ts.isTypeAliasDeclaration(d) && d.name?.text) {
                implementsSet.add(d.name.text);
              }
            }
          }
        }
      }
    }
    current = nextBaseDecl;
  }

  return {
    ...(immediateBase ? { extendsClass: immediateBase } : {}),
    ...(extendsSet.size > 0 ? { extendsClasses: [...extendsSet] } : {}),
    ...(implementsSet.size > 0 ? { implements: [...implementsSet] } : {}),
  };
}
