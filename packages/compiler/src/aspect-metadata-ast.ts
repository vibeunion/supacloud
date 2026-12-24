import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import type {
  AspectEffectKind,
  AspectEligibilityConfig,
  AspectOrderConfig,
  AspectPolicyTarget,
  AspectRefNode,
  AspectSemanticRole,
  AspectTargetContractConfig,
  DependencyOptions,
  RouteNode,
  Scope,
  StaticAspectRefSpec,
} from "./types";

export type ExtractedAspectIntrinsicMeta = Pick<
  AspectRefNode,
  | "effectKind"
  | "role"
  | "diScope"
  | "deps"
  | "dependencyOptions"
  | "intrinsicOrder"
  | "intrinsicEligibility"
  | "intrinsicTargetContract"
  | "intrinsicRequires"
>;

export type ExtractedStaticAspectMetadata = ExtractedAspectIntrinsicMeta;

const VALID_EFFECT_KINDS = new Set<AspectEffectKind>(["observer", "guard", "interceptor"]);
const VALID_ROLES = new Set<AspectSemanticRole>([
  "telemetry",
  "backpressure",
  "read-cache",
  "redaction",
  "timeout",
  "authz",
  "custom",
]);
const VALID_TARGETS = new Set<AspectPolicyTarget>(["route", "command", "job"]);
const VALID_HTTP_METHODS = new Set<RouteNode["method"]>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);
const VALID_SCOPES = new Set<Scope>(["application", "request", "job"]);

/**
 * Intrinsic compile-time metadata for `@supacloud/app` and `@supacloud/app/aspects`
 * built-in aspect constants and factory builders.
 */
export const BUILTIN_ASPECT_INTRINSIC_META: Readonly<Record<string, ExtractedAspectIntrinsicMeta>> = {
  createOtelAspect: { effectKind: "observer", role: "telemetry" },
  defaultTimingAspect: { effectKind: "observer", role: "telemetry" },
  defaultStructuredLogAspect: { effectKind: "observer", role: "telemetry" },
  createRateLimitAspect: { effectKind: "guard", role: "backpressure" },
  defaultRateLimitAspect: { effectKind: "guard", role: "backpressure" },
  createBulkheadAspect: { effectKind: "guard", role: "backpressure" },
  createCircuitBreakerAspect: { effectKind: "guard", role: "backpressure" },
  createReadCacheAspect: {
    effectKind: "interceptor",
    role: "read-cache",
    intrinsicEligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
    },
  },
  createRedactionAspect: { effectKind: "interceptor", role: "redaction" },
  createCompiledRedactorAspect: { effectKind: "interceptor", role: "redaction" },
  createTimeoutAspect: { effectKind: "interceptor", role: "timeout" },
  defaultTimeoutAspect: { effectKind: "interceptor", role: "timeout" },
  createRoutePermissionAspect: { effectKind: "guard", role: "authz" },
};

const STATIC_ASPECT_BUILDER_NAMES = new Set<string>([
  "defineStaticAspect",
  "defineInjectableAspect",
  ...Object.keys(BUILTIN_ASPECT_INTRINSIC_META),
]);

function unwrapExpr(expr: ts.Expression): ts.Expression {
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

function calleeLeafName(expr: ts.Expression): string | undefined {
  const unwrapped = unwrapExpr(expr);
  if (ts.isIdentifier(unwrapped)) return unwrapped.text;
  if (ts.isPropertyAccessExpression(unwrapped)) return unwrapped.name.text;
  return undefined;
}

export function isStaticAspectBuilderCall(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  if (!ts.isCallExpression(unwrapped)) return false;
  const leaf = calleeLeafName(unwrapped.expression);
  return leaf !== undefined && STATIC_ASPECT_BUILDER_NAMES.has(leaf);
}

function propNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function getObjProp(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && propNameText(prop.name) === key) {
      return unwrapExpr(prop.initializer);
    }
    if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === key) {
      return prop.name;
    }
  }
  return undefined;
}

function readStringProp(obj: ts.ObjectLiteralExpression, key: string): string | undefined {
  const expr = getObjProp(obj, key);
  return expr && ts.isStringLiteral(expr) ? expr.text : undefined;
}

function readBooleanProp(obj: ts.ObjectLiteralExpression, key: string): boolean | undefined {
  const expr = getObjProp(obj, key);
  if (!expr) return undefined;
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

function readStringArrayProp(obj: ts.ObjectLiteralExpression, key: string): string[] | undefined {
  const expr = getObjProp(obj, key);
  if (!expr || !ts.isArrayLiteralExpression(expr)) return undefined;
  const out: string[] = [];
  for (const el of expr.elements) {
    const unwrapped = ts.isSpreadElement(el) ? undefined : unwrapExpr(el);
    if (unwrapped && ts.isStringLiteral(unwrapped) && unwrapped.text.trim().length > 0) {
      out.push(unwrapped.text.trim());
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseOrderObject(obj: ts.ObjectLiteralExpression): AspectOrderConfig | undefined {
  const before = readStringArrayProp(obj, "before");
  const after = readStringArrayProp(obj, "after");
  if (!before && !after) return undefined;
  return {
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
  };
}

function parseEligibilityObject(obj: ts.ObjectLiteralExpression): AspectEligibilityConfig | undefined {
  const rawTargets = readStringArrayProp(obj, "allowedTargets");
  const allowedTargets = rawTargets?.filter((t): t is AspectPolicyTarget => VALID_TARGETS.has(t as AspectPolicyTarget));
  const rawMethods = readStringArrayProp(obj, "httpMethods");
  const httpMethods = rawMethods?.filter((m): m is RouteNode["method"] => VALID_HTTP_METHODS.has(m as RouteNode["method"]));
  const readOnlyOnly = readBooleanProp(obj, "readOnlyOnly");
  const forbidInsideTransaction = readBooleanProp(obj, "forbidInsideTransaction");
  const requireIdempotency = readBooleanProp(obj, "requireIdempotency");
  const requireAuth = readBooleanProp(obj, "requireAuth");

  if (
    (!allowedTargets || allowedTargets.length === 0)
    && (!httpMethods || httpMethods.length === 0)
    && readOnlyOnly === undefined
    && forbidInsideTransaction === undefined
    && requireIdempotency === undefined
    && requireAuth === undefined
  ) {
    return undefined;
  }
  return {
    ...(allowedTargets && allowedTargets.length > 0 ? { allowedTargets } : {}),
    ...(httpMethods && httpMethods.length > 0 ? { httpMethods } : {}),
    ...(readOnlyOnly !== undefined ? { readOnlyOnly } : {}),
    ...(forbidInsideTransaction !== undefined ? { forbidInsideTransaction } : {}),
    ...(requireIdempotency !== undefined ? { requireIdempotency } : {}),
    ...(requireAuth !== undefined ? { requireAuth } : {}),
  };
}

function parseTargetContractObject(obj: ts.ObjectLiteralExpression): AspectTargetContractConfig | undefined {
  const requireErrorMappings = readBooleanProp(obj, "requireErrorMappings");
  const requireResponseSchema = readBooleanProp(obj, "requireResponseSchema");
  const requireAudit = readBooleanProp(obj, "requireAudit");
  const requireModuleTags = readStringArrayProp(obj, "requireModuleTags");
  const forbidPublicAuth = readBooleanProp(obj, "forbidPublicAuth");
  const requireCacheTags = readBooleanProp(obj, "requireCacheTags");
  const message = readStringProp(obj, "message")?.trim();

  if (
    requireErrorMappings === undefined
    && requireResponseSchema === undefined
    && requireAudit === undefined
    && (!requireModuleTags || requireModuleTags.length === 0)
    && forbidPublicAuth === undefined
    && requireCacheTags === undefined
    && !message
  ) {
    return undefined;
  }
  return {
    ...(requireErrorMappings !== undefined ? { requireErrorMappings } : {}),
    ...(requireResponseSchema !== undefined ? { requireResponseSchema } : {}),
    ...(requireAudit !== undefined ? { requireAudit } : {}),
    ...(requireModuleTags && requireModuleTags.length > 0 ? { requireModuleTags } : {}),
    ...(forbidPublicAuth !== undefined ? { forbidPublicAuth } : {}),
    ...(requireCacheTags !== undefined ? { requireCacheTags } : {}),
    ...(message ? { message } : {}),
  };
}

function collectFileImportBindings(sf: ts.SourceFile): Map<string, { exportedName: string; moduleSpecifier: string }> {
  const map = new Map<string, { exportedName: string; moduleSpecifier: string }>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const modSpec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const el of clause.namedBindings.elements) {
      if (el.isTypeOnly) continue;
      const localName = el.name.text;
      const exportedName = el.propertyName ? el.propertyName.text : localName;
      map.set(localName, { exportedName, moduleSpecifier: modSpec });
    }
  }
  return map;
}

function normalizePrerequisiteFrom(
  rawFrom: string,
  declaringFileAbs: string,
  projectRoot: string,
): string {
  if (!rawFrom.startsWith("./") && !rawFrom.startsWith("../")) {
    return rawFrom;
  }
  const resolvedCandidate = resolve(dirname(declaringFileAbs), rawFrom);
  const relToProject = relative(projectRoot, resolvedCandidate).split(sep).join("/");
  return relToProject.startsWith(".") ? relToProject : `./${relToProject}`;
}

function selfFileProjectSpecifier(declaringFileAbs: string, projectRoot: string): string {
  const rel = relative(projectRoot, declaringFileAbs).split(sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function parseRequiresArray(
  obj: ts.ObjectLiteralExpression,
  sf: ts.SourceFile,
  projectRoot: string,
): StaticAspectRefSpec[] | undefined {
  const expr = getObjProp(obj, "requires");
  if (!expr || !ts.isArrayLiteralExpression(expr)) return undefined;
  const importBindings = collectFileImportBindings(sf);
  const specs: StaticAspectRefSpec[] = [];

  for (const el of expr.elements) {
    if (ts.isSpreadElement(el)) continue;
    const item = unwrapExpr(el);
    if (ts.isIdentifier(item)) {
      const imported = importBindings.get(item.text);
      if (imported) {
        specs.push({
          name: imported.exportedName,
          from: normalizePrerequisiteFrom(imported.moduleSpecifier, sf.fileName, projectRoot),
        });
      } else {
        specs.push({
          name: item.text,
          from: selfFileProjectSpecifier(sf.fileName, projectRoot),
        });
      }
      continue;
    }
    if (ts.isObjectLiteralExpression(item)) {
      const name = readStringProp(item, "name")?.trim();
      if (!name) continue;
      const rawFrom = readStringProp(item, "from")?.trim();
      const from = rawFrom
        ? normalizePrerequisiteFrom(rawFrom, sf.fileName, projectRoot)
        : selfFileProjectSpecifier(sf.fileName, projectRoot);
      specs.push({ name, from });
    }
  }
  return specs.length > 0 ? specs : undefined;
}

function unwrapForwardRefAst(expr: ts.Expression): ts.Expression {
  const unwrapped = unwrapExpr(expr);
  if (ts.isCallExpression(unwrapped)) {
    const leaf = calleeLeafName(unwrapped.expression);
    if (leaf === "forwardRef") {
      const fn = unwrapped.arguments[0];
      if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && !ts.isBlock(fn.body)) {
        return unwrapForwardRefAst(fn.body);
      }
    }
  }
  return unwrapped;
}

async function parseInjectableDeps(
  obj: ts.ObjectLiteralExpression,
  sf: ts.SourceFile,
  resolveTokenName?: (expr: ts.Expression) => Promise<string>,
): Promise<{ deps: string[]; dependencyOptions: DependencyOptions[] } | undefined> {
  const expr = getObjProp(obj, "deps");
  if (!expr || !ts.isArrayLiteralExpression(expr)) return undefined;
  const importBindings = collectFileImportBindings(sf);
  const deps: string[] = [];
  const dependencyOptions: DependencyOptions[] = [];

  const tokenOf = async (rawTokenExpr: ts.Expression): Promise<string | undefined> => {
    const tokenExpr = unwrapForwardRefAst(rawTokenExpr);
    if (resolveTokenName) {
      return await resolveTokenName(tokenExpr);
    }
    if (ts.isStringLiteral(tokenExpr)) return tokenExpr.text;
    if (ts.isIdentifier(tokenExpr)) {
      return importBindings.get(tokenExpr.text)?.exportedName ?? tokenExpr.text;
    }
    return tokenExpr.getText(sf).trim() || undefined;
  };

  for (const el of expr.elements) {
    if (ts.isSpreadElement(el)) continue;
    const item = unwrapExpr(el);
    if (ts.isObjectLiteralExpression(item)) {
      const innerTokenExpr = getObjProp(item, "token");
      if (!innerTokenExpr) continue;
      const tokenName = await tokenOf(innerTokenExpr);
      if (!tokenName) continue;
      deps.push(tokenName);
      dependencyOptions.push({
        ...(readBooleanProp(item, "optional") === true ? { optional: true } : {}),
        ...(readBooleanProp(item, "self") === true ? { self: true } : {}),
        ...(readBooleanProp(item, "skipSelf") === true ? { skipSelf: true } : {}),
        ...(readBooleanProp(item, "host") === true ? { host: true } : {}),
      });
    } else {
      const tokenName = await tokenOf(item);
      if (!tokenName) continue;
      deps.push(tokenName);
      dependencyOptions.push({});
    }
  }
  return { deps, dependencyOptions };
}

/**
 * Extracts compile-time Metalama metadata (`effectKind`, `role`, `order`, `eligibility`,
 * `requires`, `requireTargetContract`, and static DI `deps`/`diScope`) from an aspect
 * initializer AST expression.
 */
export async function extractStaticAspectMetadataFromExpression(
  rawExpr: ts.Expression,
  options: {
    readonly projectRoot: string;
    readonly resolveTokenName?: (expr: ts.Expression) => Promise<string>;
  },
): Promise<ExtractedAspectIntrinsicMeta> {
  const expr = unwrapExpr(rawExpr);
  if (ts.isIdentifier(expr)) {
    const builtinConst = BUILTIN_ASPECT_INTRINSIC_META[expr.text];
    if (builtinConst) return { ...builtinConst };
    return {};
  }
  if (!ts.isCallExpression(expr)) {
    return {};
  }
  const leaf = calleeLeafName(expr.expression);
  if (!leaf) return {};

  const builtin = BUILTIN_ASPECT_INTRINSIC_META[leaf];
  if (builtin) {
    // Refine redaction effectKind when `redactResponse: false` literal is passed
    if (leaf === "createRedactionAspect" || leaf === "createCompiledRedactorAspect") {
      const firstArg = expr.arguments[0] ? unwrapExpr(expr.arguments[0]) : undefined;
      if (firstArg && ts.isObjectLiteralExpression(firstArg) && readBooleanProp(firstArg, "redactResponse") === false) {
        return { ...builtin, effectKind: "observer" };
      }
    }
    return { ...builtin };
  }

  if (leaf !== "defineStaticAspect" && leaf !== "defineInjectableAspect") {
    return {};
  }

  const metaArg = expr.arguments[0] ? unwrapExpr(expr.arguments[0]) : undefined;
  if (!metaArg || !ts.isObjectLiteralExpression(metaArg)) {
    return leaf === "defineInjectableAspect" ? { diScope: "application", deps: [], dependencyOptions: [] } : {};
  }

  const sf = metaArg.getSourceFile();
  const rawEffectKind = readStringProp(metaArg, "effectKind");
  const effectKind = rawEffectKind && VALID_EFFECT_KINDS.has(rawEffectKind as AspectEffectKind)
    ? (rawEffectKind as AspectEffectKind)
    : undefined;
  const rawRole = readStringProp(metaArg, "role");
  const role = rawRole && VALID_ROLES.has(rawRole as AspectSemanticRole)
    ? (rawRole as AspectSemanticRole)
    : undefined;

  const orderProp = getObjProp(metaArg, "order");
  const intrinsicOrder = orderProp && ts.isObjectLiteralExpression(orderProp)
    ? parseOrderObject(orderProp)
    : parseOrderObject(metaArg);
  const eligProp = getObjProp(metaArg, "eligibility");
  const intrinsicEligibility = eligProp && ts.isObjectLiteralExpression(eligProp)
    ? parseEligibilityObject(eligProp)
    : undefined;
  const contractProp = getObjProp(metaArg, "requireTargetContract");
  const intrinsicTargetContract = contractProp && ts.isObjectLiteralExpression(contractProp)
    ? parseTargetContractObject(contractProp)
    : undefined;
  const intrinsicRequires = parseRequiresArray(metaArg, sf, options.projectRoot);

  let diFields: Pick<ExtractedAspectIntrinsicMeta, "diScope" | "deps" | "dependencyOptions"> = {};
  if (leaf === "defineInjectableAspect") {
    const rawScope = readStringProp(metaArg, "scope");
    const diScope: Scope = rawScope && VALID_SCOPES.has(rawScope as Scope)
      ? (rawScope as Scope)
      : "application";
    const parsedDeps = await parseInjectableDeps(metaArg, sf, options.resolveTokenName);
    diFields = {
      diScope,
      deps: parsedDeps?.deps ?? [],
      ...(parsedDeps && parsedDeps.dependencyOptions.length > 0
        ? { dependencyOptions: parsedDeps.dependencyOptions }
        : {}),
    };
  }

  return {
    ...(effectKind ? { effectKind } : {}),
    ...(role ? { role } : {}),
    ...(intrinsicOrder ? { intrinsicOrder } : {}),
    ...(intrinsicEligibility ? { intrinsicEligibility } : {}),
    ...(intrinsicTargetContract ? { intrinsicTargetContract } : {}),
    ...(intrinsicRequires ? { intrinsicRequires } : {}),
    ...diFields,
  };
}

function resolveRelativeFileCandidate(baseDir: string, specifier: string): string | undefined {
  for (const suffix of ["", ".ts", ".mts", ".js", ".mjs", "/index.ts", "/index.mts", "/index.js"]) {
    const candidate = resolve(baseDir, `${specifier}${suffix}`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Extracts intrinsic aspect metadata for a symbol exported from a local file or
 * `@supacloud/app` package specifier (used by `defaultAspects`, `aspectPolicies`,
 * `fabrics`, and transitive `requires` resolution).
 */
export async function extractStaticAspectMetadataForSpec(input: {
  readonly symbolName: string;
  readonly importModule?: string;
  readonly resolvedLocalFile?: string;
  readonly projectRoot: string;
}): Promise<ExtractedAspectIntrinsicMeta> {
  if (
    input.importModule === "@supacloud/app/aspects"
    || input.importModule === "@supacloud/app"
    || input.importModule === "@supacloud/app/core"
    || input.importModule === "@supacloud/app/execution"
  ) {
    const builtin = BUILTIN_ASPECT_INTRINSIC_META[input.symbolName];
    return builtin ? { ...builtin } : {};
  }
  if (!input.resolvedLocalFile || !existsSync(input.resolvedLocalFile)) {
    return {};
  }

  const visited = new Set<string>();
  const inspectFile = async (absFile: string, targetSymbol: string): Promise<ExtractedAspectIntrinsicMeta> => {
    const key = `${absFile}::${targetSymbol}`;
    if (visited.has(key)) return {};
    visited.add(key);

    const content = await readFile(absFile, "utf8");
    const ast = await ts.createSourceFile(absFile, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const localDecls = new Map<string, ts.VariableDeclaration>();
    const imports = collectFileImportBindings(ast);

    for (const stmt of ast.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            localDecls.set(decl.name.text, decl);
          }
        }
      }
      if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.name.text !== targetSymbol) continue;
          const origName = spec.propertyName ? spec.propertyName.text : spec.name.text;
          if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
            const modText = stmt.moduleSpecifier.text;
            if (modText.startsWith("./") || modText.startsWith("../")) {
              const targetFile = resolveRelativeFileCandidate(dirname(absFile), modText);
              if (targetFile) return await inspectFile(targetFile, origName);
            } else if (modText.startsWith("@supacloud/app")) {
              return BUILTIN_ASPECT_INTRINSIC_META[origName] ?? {};
            }
          } else {
            const local = localDecls.get(origName);
            if (local?.initializer) {
              return await extractStaticAspectMetadataFromExpression(local.initializer, {
                projectRoot: input.projectRoot,
              });
            }
          }
        }
      } else if (ts.isExportDeclaration(stmt) && !stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const modText = stmt.moduleSpecifier.text;
        if (modText.startsWith("./") || modText.startsWith("../")) {
          const targetFile = resolveRelativeFileCandidate(dirname(absFile), modText);
          if (targetFile) {
            const reexported = await inspectFile(targetFile, targetSymbol);
            if (Object.keys(reexported).length > 0) return reexported;
          }
        }
      }
    }

    const foundDecl = localDecls.get(targetSymbol);
    if (foundDecl?.initializer) {
      const init = unwrapExpr(foundDecl.initializer);
      if (ts.isIdentifier(init)) {
        const imp = imports.get(init.text);
        if (imp) {
          if (imp.moduleSpecifier.startsWith("./") || imp.moduleSpecifier.startsWith("../")) {
            const targetFile = resolveRelativeFileCandidate(dirname(absFile), imp.moduleSpecifier);
            if (targetFile) return await inspectFile(targetFile, imp.exportedName);
          } else if (imp.moduleSpecifier.startsWith("@supacloud/app")) {
            return BUILTIN_ASPECT_INTRINSIC_META[imp.exportedName] ?? {};
          }
        }
      }
      return await extractStaticAspectMetadataFromExpression(foundDecl.initializer, {
        projectRoot: input.projectRoot,
      });
    }
    return {};
  };

  return await inspectFile(input.resolvedLocalFile, input.symbolName);
}
