import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import type {
  AspectEffectKind,
  AspectEligibilityConfig,
  AspectOptionsStrategy,
  AspectOrderConfig,
  AspectPolicyTarget,
  AspectRefNode,
  AspectSemanticRole,
  AspectTargetContractConfig,
  DependencyOptions,
  RouteAuth,
  RouteNode,
  Scope,
  StaticAspectJsonValue,
  StaticAspectRefSpec,
} from "./types";
import { extractInternalVisibilityFromMetaObject } from "./internal-visibility";

export type ExtractedAspectIntrinsicMeta = Pick<
  AspectRefNode,
  | "effectKind"
  | "role"
  | "optionsStrategy"
  | "inheritable"
  | "experimental"
  | "internal"
  | "diScope"
  | "deps"
  | "dependencyOptions"
  | "intrinsicOrder"
  | "intrinsicEligibility"
  | "intrinsicTargetContract"
  | "intrinsicRequires"
  | "intrinsicConflictsWith"
  | "stateful"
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
  "contract",
  "custom",
]);
const VALID_ROUTE_AUTH = new Set<RouteAuth>(["public", "authenticated", "permission"]);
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
  rateLimitAspect: {
    effectKind: "guard",
    role: "backpressure",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "application",
    deps: ["RATE_LIMIT_STORE_PORT"],
    dependencyOptions: [{ optional: true }],
  },
  createBulkheadAspect: { effectKind: "guard", role: "backpressure" },
  createCircuitBreakerAspect: { effectKind: "guard", role: "backpressure" },
  createReadCacheAspect: {
    effectKind: "interceptor",
    role: "read-cache",
    intrinsicEligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidStreaming: true,
    },
  },
  readCacheAspect: {
    effectKind: "interceptor",
    role: "read-cache",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "application",
    deps: ["READ_CACHE_STORE_PORT"],
    intrinsicEligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidStreaming: true,
    },
  },
  createRedactionAspect: { effectKind: "interceptor", role: "redaction" },
  createCompiledRedactorAspect: { effectKind: "interceptor", role: "redaction" },
  createTimeoutAspect: { effectKind: "interceptor", role: "timeout" },
  defaultTimeoutAspect: { effectKind: "interceptor", role: "timeout" },
  createRoutePermissionAspect: { effectKind: "guard", role: "authz" },
  rebacGuardAspect: {
    effectKind: "guard",
    role: "authz",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "application",
    deps: ["RESOURCE_AUTHZ_EXPLAIN_PORT"],
    intrinsicEligibility: {
      requireAuth: true,
      forbidInsideTransaction: true,
    },
  },
  createRebacGuardAspect: {
    effectKind: "guard",
    role: "authz",
    optionsStrategy: "merge",
    inheritable: true,
    intrinsicEligibility: {
      requireAuth: true,
      forbidInsideTransaction: true,
    },
  },
  createCacheInvalidationAspect: {
    effectKind: "observer",
    role: "custom",
    intrinsicEligibility: {
      allowedTargets: ["command", "route", "job"],
      httpMethods: ["POST", "PUT", "PATCH", "DELETE"],
    },
  },
  cacheInvalidationAspect: {
    effectKind: "observer",
    role: "custom",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "application",
    deps: ["READ_CACHE_STORE_PORT"],
    intrinsicEligibility: {
      allowedTargets: ["command", "route", "job"],
      httpMethods: ["POST", "PUT", "PATCH", "DELETE"],
    },
  },
  createContractAspect: { effectKind: "guard", role: "contract" },
  createMetricsAspect: { effectKind: "observer", role: "telemetry" },
  injectableReadCacheAspect: {
    effectKind: "interceptor",
    role: "read-cache",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "application",
    deps: ["READ_CACHE_STORE"],
    dependencyOptions: [{}],
    intrinsicEligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidStreaming: true,
    },
  },
  profileReadCacheAspect: {
    effectKind: "interceptor",
    role: "read-cache",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "application",
    deps: ["READ_CACHE_STORE_PORT", "CACHING_PROFILES", "CACHE_LOCK_MANAGER"],
    dependencyOptions: [{}, { optional: true }, { optional: true }],
    intrinsicEligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidStreaming: true,
    },
  },
  injectableCacheInvalidationAspect: {
    effectKind: "observer",
    role: "custom",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "application",
    deps: ["READ_CACHE_STORE"],
    dependencyOptions: [{}],
    intrinsicEligibility: {
      allowedTargets: ["command", "route", "job"],
      httpMethods: ["POST", "PUT", "PATCH", "DELETE"],
    },
  },
  injectableRateLimitAspect: {
    effectKind: "guard",
    role: "backpressure",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "application",
    deps: ["RATE_LIMIT_STORE"],
    dependencyOptions: [{}],
  },
  injectableMetricsAspect: {
    effectKind: "observer",
    role: "telemetry",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "application",
    deps: ["METRICS_COLLECTOR"],
    dependencyOptions: [{}],
  },
  createRequestMemoizeAspect: {
    effectKind: "interceptor",
    role: "read-cache",
    optionsStrategy: "merge",
    inheritable: true,
    intrinsicEligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidInsideTransaction: true,
      forbidStreaming: true,
    },
  },
  requestMemoizeAspect: {
    effectKind: "interceptor",
    role: "read-cache",
    optionsStrategy: "merge",
    inheritable: true,
    diScope: "request",
    deps: [],
    intrinsicEligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET", "HEAD"],
      readOnlyOnly: true,
      forbidInsideTransaction: true,
      forbidStreaming: true,
    },
  },
};

/** Built-in `@supacloud/app` symbols that are parameterized aspect factories (`(options) => Aspect`). */
export const BUILTIN_ASPECT_FACTORY_NAMES = new Set<string>([
  "createOtelAspect",
  "createRateLimitAspect",
  "rateLimitAspect",
  "createBulkheadAspect",
  "createCircuitBreakerAspect",
  "createReadCacheAspect",
  "readCacheAspect",
  "createRequestMemoizeAspect",
  "requestMemoizeAspect",
  "createRedactionAspect",
  "createCompiledRedactorAspect",
  "createTimeoutAspect",
  "createRoutePermissionAspect",
  "rebacGuardAspect",
  "createRebacGuardAspect",
  "createCacheInvalidationAspect",
  "cacheInvalidationAspect",
  "createContractAspect",
  "createMetricsAspect",
  "injectableReadCacheAspect",
  "profileReadCacheAspect",
  "injectableCacheInvalidationAspect",
  "injectableRateLimitAspect",
  "injectableMetricsAspect",
]);

/** Built-in parameterized aspect factories whose options argument is optional (`factory()` valid without args). */
export const OPTIONAL_ARG_BUILTIN_ASPECT_FACTORIES: ReadonlySet<string> = new Set<string>([
  "createRequestMemoizeAspect",
  "requestMemoizeAspect",
  "injectableReadCacheAspect",
  "profileReadCacheAspect",
  "injectableCacheInvalidationAspect",
  "injectableRateLimitAspect",
  "injectableMetricsAspect",
]);

const STATIC_ASPECT_BUILDER_NAMES = new Set<string>([
  "defineStaticAspect",
  "defineBoundaryAdvice",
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

/**
 * Returns true when `expr` is a call expression producing a concrete `Aspect` instance
 * (`defineStaticAspect`, `defineBoundaryAdvice`, `defineInjectableAspect`, or an invoked built-in factory).
 */
export function isStaticAspectBuilderCall(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  if (!ts.isCallExpression(unwrapped)) return false;
  const leaf = calleeLeafName(unwrapped.expression);
  return leaf !== undefined && STATIC_ASPECT_BUILDER_NAMES.has(leaf);
}

/**
 * Returns true when `expr` is a `defineStaticAspectFactory(...)` call producing a parameterized
 * `StaticAspectFactory` (which must be invoked with static JSON arguments rather than referenced bare).
 */
export function isStaticAspectFactoryBuilderCall(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  if (!ts.isCallExpression(unwrapped)) return false;
  const leaf = calleeLeafName(unwrapped.expression);
  return leaf === "defineStaticAspectFactory" || leaf === "defineInjectableAspectFactory";
}

function propNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function hasObjectMemberNamed(obj: ts.ObjectLiteralExpression, key: string): boolean {
  return obj.properties.some((prop) => {
    if (
      (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop))
      && propNameText(prop.name) === key
    ) {
      return true;
    }
    return ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === key;
  });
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

/**
 * Parses an AST expression into a guaranteed compile-time static JSON literal
 * (`string | number | boolean | null | array | plain object`), optionally following
 * `const` variable initializers via `resolveConstInitializer`. Rejects closures,
 * runtime variables, spreads, getters, and `undefined`.
 */
export async function extractStaticAspectJsonLiteral(
  rawExpr: ts.Expression,
  resolveConstInitializer?: (id: ts.Identifier) => Promise<ts.Expression | undefined> | ts.Expression | undefined,
  seenNodes: Set<ts.Node> = new Set(),
): Promise<{ readonly ok: true; readonly value: StaticAspectJsonValue } | { readonly ok: false; readonly reason: string }> {
  const expr = unwrapExpr(rawExpr);
  if (seenNodes.has(expr)) {
    return { ok: false, reason: "cyclic constant reference" };
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return { ok: true, value: expr.text };
  }
  if (ts.isNumericLiteral(expr)) {
    const num = Number(expr.text);
    return Number.isFinite(num)
      ? { ok: true, value: num }
      : { ok: false, reason: `non-finite numeric literal '${expr.text}'` };
  }
  if (
    ts.isPrefixUnaryExpression(expr)
    && (expr.operator === ts.SyntaxKind.MinusToken || expr.operator === ts.SyntaxKind.PlusToken)
  ) {
    const operand = unwrapExpr(expr.operand);
    if (ts.isNumericLiteral(operand)) {
      const raw = Number(operand.text);
      const signed = expr.operator === ts.SyntaxKind.MinusToken ? -raw : raw;
      return Number.isFinite(signed)
        ? { ok: true, value: signed }
        : { ok: false, reason: `non-finite numeric literal` };
    }
  }
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return { ok: true, value: true };
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return { ok: true, value: false };
  if (expr.kind === ts.SyntaxKind.NullKeyword) return { ok: true, value: null };

  if (ts.isArrayLiteralExpression(expr)) {
    const nextSeen = new Set(seenNodes).add(expr);
    const items: StaticAspectJsonValue[] = [];
    for (const el of expr.elements) {
      if (ts.isSpreadElement(el)) {
        return { ok: false, reason: "array spread is not allowed in static aspect factory arguments" };
      }
      if (ts.isOmittedExpression(el)) {
        return { ok: false, reason: "sparse array hole is not allowed in static aspect factory arguments" };
      }
      const parsed = await extractStaticAspectJsonLiteral(el, resolveConstInitializer, nextSeen);
      if (!parsed.ok) return parsed;
      items.push(parsed.value);
    }
    return { ok: true, value: items };
  }

  if (ts.isObjectLiteralExpression(expr)) {
    const nextSeen = new Set(seenNodes).add(expr);
    const record: Record<string, StaticAspectJsonValue> = {};
    for (const prop of expr.properties) {
      if (ts.isSpreadAssignment(prop)) {
        return { ok: false, reason: "object spread is not allowed in static aspect factory arguments" };
      }
      if (ts.isPropertyAssignment(prop)) {
        if (ts.isComputedPropertyName(prop.name)) {
          return { ok: false, reason: "computed property names are not allowed in static aspect factory arguments" };
        }
        const key = propNameText(prop.name);
        if (!key) {
          return { ok: false, reason: "unsupported property key in static aspect factory arguments" };
        }
        const parsed = await extractStaticAspectJsonLiteral(prop.initializer, resolveConstInitializer, nextSeen);
        if (!parsed.ok) return parsed;
        record[key] = parsed.value;
        continue;
      }
      if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        const parsed = await extractStaticAspectJsonLiteral(prop.name, resolveConstInitializer, nextSeen);
        if (!parsed.ok) return parsed;
        record[prop.name.text] = parsed.value;
        continue;
      }
      return { ok: false, reason: "functions, methods, or accessors are not allowed in static aspect factory arguments" };
    }
    return { ok: true, value: record };
  }

  if (ts.isIdentifier(expr)) {
    if (expr.text === "undefined" || expr.text === "NaN" || expr.text === "Infinity") {
      return { ok: false, reason: `'${expr.text}' is not a valid static JSON literal` };
    }
    if (resolveConstInitializer) {
      const nextSeen = new Set(seenNodes).add(expr);
      const init = await resolveConstInitializer(expr);
      if (init) {
        return await extractStaticAspectJsonLiteral(init, resolveConstInitializer, nextSeen);
      }
    }
    return { ok: false, reason: `runtime or non-const identifier '${expr.text}'` };
  }

  return { ok: false, reason: `dynamic expression '${expr.getText(expr.getSourceFile())}'` };
}

function parseSyncStaticJsonArray(expr: ts.Expression): StaticAspectJsonValue[] | undefined {
  const unwrapped = unwrapExpr(expr);
  if (!ts.isArrayLiteralExpression(unwrapped)) return undefined;
  const parseSyncValue = (node: ts.Expression): { ok: true; value: StaticAspectJsonValue } | { ok: false } => {
    const inner = unwrapExpr(node);
    if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return { ok: true, value: inner.text };
    if (ts.isNumericLiteral(inner)) {
      const n = Number(inner.text);
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
    }
    if (
      ts.isPrefixUnaryExpression(inner)
      && (inner.operator === ts.SyntaxKind.MinusToken || inner.operator === ts.SyntaxKind.PlusToken)
      && ts.isNumericLiteral(unwrapExpr(inner.operand))
    ) {
      const n = Number((unwrapExpr(inner.operand) as ts.NumericLiteral).text);
      const signed = inner.operator === ts.SyntaxKind.MinusToken ? -n : n;
      return Number.isFinite(signed) ? { ok: true, value: signed } : { ok: false };
    }
    if (inner.kind === ts.SyntaxKind.TrueKeyword) return { ok: true, value: true };
    if (inner.kind === ts.SyntaxKind.FalseKeyword) return { ok: true, value: false };
    if (inner.kind === ts.SyntaxKind.NullKeyword) return { ok: true, value: null };
    if (ts.isArrayLiteralExpression(inner)) {
      const arr: StaticAspectJsonValue[] = [];
      for (const el of inner.elements) {
        if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) return { ok: false };
        const p = parseSyncValue(el);
        if (!p.ok) return { ok: false };
        arr.push(p.value);
      }
      return { ok: true, value: arr };
    }
    if (ts.isObjectLiteralExpression(inner)) {
      const obj: Record<string, StaticAspectJsonValue> = {};
      for (const prop of inner.properties) {
        if (!ts.isPropertyAssignment(prop) || ts.isComputedPropertyName(prop.name)) return { ok: false };
        const k = propNameText(prop.name);
        if (!k) return { ok: false };
        const p = parseSyncValue(prop.initializer);
        if (!p.ok) return { ok: false };
        obj[k] = p.value;
      }
      return { ok: true, value: obj };
    }
    return { ok: false };
  };
  const out: StaticAspectJsonValue[] = [];
  for (const el of unwrapped.elements) {
    if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) return undefined;
    const parsed = parseSyncValue(el);
    if (!parsed.ok) return undefined;
    out.push(parsed.value);
  }
  return out;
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
  const forbidStreaming = readBooleanProp(obj, "forbidStreaming");
  const rawAllowedAuth = readStringArrayProp(obj, "allowedAuth");
  const allowedAuth = rawAllowedAuth?.filter((a): a is RouteAuth => VALID_ROUTE_AUTH.has(a as RouteAuth));
  const requireModuleTags = readStringArrayProp(obj, "requireModuleTags");
  const forbidModuleTags = readStringArrayProp(obj, "forbidModuleTags");

  if (
    (!allowedTargets || allowedTargets.length === 0)
    && (!httpMethods || httpMethods.length === 0)
    && readOnlyOnly === undefined
    && forbidInsideTransaction === undefined
    && requireIdempotency === undefined
    && requireAuth === undefined
    && forbidStreaming === undefined
    && (!allowedAuth || allowedAuth.length === 0)
    && (!requireModuleTags || requireModuleTags.length === 0)
    && (!forbidModuleTags || forbidModuleTags.length === 0)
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
    ...(forbidStreaming !== undefined ? { forbidStreaming } : {}),
    ...(allowedAuth && allowedAuth.length > 0 ? { allowedAuth } : {}),
    ...(requireModuleTags && requireModuleTags.length > 0 ? { requireModuleTags } : {}),
    ...(forbidModuleTags && forbidModuleTags.length > 0 ? { forbidModuleTags } : {}),
  };
}

function parseTargetContractObject(obj: ts.ObjectLiteralExpression): AspectTargetContractConfig | undefined {
  const requireErrorMappings = readBooleanProp(obj, "requireErrorMappings");
  const requireInputSchema = readBooleanProp(obj, "requireInputSchema");
  const requireResponseSchema = readBooleanProp(obj, "requireResponseSchema");
  const requireAudit = readBooleanProp(obj, "requireAudit");
  const requireIdempotency = readBooleanProp(obj, "requireIdempotency");
  const requireTransaction = readBooleanProp(obj, "requireTransaction");
  const requireModuleTags = readStringArrayProp(obj, "requireModuleTags");
  const forbidPublicAuth = readBooleanProp(obj, "forbidPublicAuth");
  const requireCacheTags = readBooleanProp(obj, "requireCacheTags");
  const message = readStringProp(obj, "message")?.trim();

  if (
    requireErrorMappings === undefined
    && requireInputSchema === undefined
    && requireResponseSchema === undefined
    && requireAudit === undefined
    && requireIdempotency === undefined
    && requireTransaction === undefined
    && (!requireModuleTags || requireModuleTags.length === 0)
    && forbidPublicAuth === undefined
    && requireCacheTags === undefined
    && !message
  ) {
    return undefined;
  }
  return {
    ...(requireErrorMappings !== undefined ? { requireErrorMappings } : {}),
    ...(requireInputSchema !== undefined ? { requireInputSchema } : {}),
    ...(requireResponseSchema !== undefined ? { requireResponseSchema } : {}),
    ...(requireAudit !== undefined ? { requireAudit } : {}),
    ...(requireIdempotency !== undefined ? { requireIdempotency } : {}),
    ...(requireTransaction !== undefined ? { requireTransaction } : {}),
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
    if (ts.isCallExpression(item)) {
      const callee = unwrapExpr(item.expression);
      if (ts.isIdentifier(callee)) {
        const syntheticArr = ts.factory.createArrayLiteralExpression([...item.arguments]);
        const parsedArgs = parseSyncStaticJsonArray(syntheticArr);
        if (parsedArgs !== undefined) {
          const imported = importBindings.get(callee.text);
          specs.push({
            name: imported ? imported.exportedName : callee.text,
            from: imported
              ? normalizePrerequisiteFrom(imported.moduleSpecifier, sf.fileName, projectRoot)
              : selfFileProjectSpecifier(sf.fileName, projectRoot),
            args: parsedArgs,
          });
        }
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
      const argsProp = getObjProp(item, "args");
      const parsedArgs = argsProp ? parseSyncStaticJsonArray(argsProp) : undefined;
      specs.push({
        name,
        from,
        ...(parsedArgs !== undefined ? { args: parsedArgs } : {}),
      });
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

function extractReturnedExpressionFromFunction(
  fn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration,
): ts.Expression | undefined {
  if (!fn.body) return undefined;
  if (!ts.isBlock(fn.body)) {
    return unwrapExpr(fn.body);
  }
  for (const stmt of fn.body.statements) {
    if (ts.isReturnStatement(stmt) && stmt.expression) {
      return unwrapExpr(stmt.expression);
    }
  }
  return undefined;
}

function refineBuiltinMetadataWithFactoryArgs(
  symbolName: string,
  base: ExtractedAspectIntrinsicMeta,
  factoryArgs?: readonly StaticAspectJsonValue[],
): ExtractedAspectIntrinsicMeta {
  if (symbolName === "createRedactionAspect" || symbolName === "createCompiledRedactorAspect") {
    const first = factoryArgs?.[0];
    if (
      first !== null
      && first !== undefined
      && typeof first === "object"
      && !Array.isArray(first)
      && (first as Readonly<Record<string, StaticAspectJsonValue>>)["redactResponse"] === false
    ) {
      return { ...base, effectKind: "observer" };
    }
  }
  return { ...base };
}

/**
 * Extracts compile-time Metalama metadata (`effectKind`, `role`, `order`, `eligibility`,
 * `requires`, `requireTargetContract`, and static DI `deps`/`diScope`) from an aspect
 * or static aspect factory AST declaration/initializer expression.
 */
export async function extractStaticAspectMetadataFromDeclarationOrExpression(
  node: ts.Declaration | ts.Expression,
  options: {
    readonly projectRoot: string;
    readonly resolveTokenName?: (expr: ts.Expression) => Promise<string>;
    readonly factoryArgs?: readonly StaticAspectJsonValue[];
  },
): Promise<ExtractedAspectIntrinsicMeta> {
  if (ts.isFunctionDeclaration(node)) {
    const ret = extractReturnedExpressionFromFunction(node);
    const extracted = ret ? await extractStaticAspectMetadataFromExpression(ret, options) : {};
    if (
      Object.keys(extracted).length === 0
      && node.name?.text
      && /^create[A-Z].*ContractAspect$/.test(node.name.text)
      && node.body?.getText(node.getSourceFile()).includes("CompiledContractError")
    ) {
      return { effectKind: "guard", role: "contract" };
    }
    return extracted;
  }
  if (ts.isVariableDeclaration(node)) {
    return node.initializer ? await extractStaticAspectMetadataFromExpression(node.initializer, options) : {};
  }
  if (
    node.kind === ts.SyntaxKind.Parameter
    || ts.isClassDeclaration(node)
    || ts.isImportSpecifier(node)
    || ts.isExportSpecifier(node)
  ) {
    return {};
  }
  return await extractStaticAspectMetadataFromExpression(node as ts.Expression, options);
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
    readonly factoryArgs?: readonly StaticAspectJsonValue[];
  },
): Promise<ExtractedAspectIntrinsicMeta> {
  const expr = unwrapExpr(rawExpr);
  if (ts.isIdentifier(expr)) {
    const builtinConst = BUILTIN_ASPECT_INTRINSIC_META[expr.text];
    if (builtinConst) {
      return refineBuiltinMetadataWithFactoryArgs(expr.text, builtinConst, options.factoryArgs);
    }
    return {};
  }
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    const ret = extractReturnedExpressionFromFunction(expr);
    return ret ? await extractStaticAspectMetadataFromExpression(ret, options) : {};
  }
  if (!ts.isCallExpression(expr)) {
    return {};
  }
  const leaf = calleeLeafName(expr.expression);
  if (!leaf) return {};

  const builtin = BUILTIN_ASPECT_INTRINSIC_META[leaf];
  if (builtin) {
    if (leaf === "createRedactionAspect" || leaf === "createCompiledRedactorAspect") {
      const firstArg = expr.arguments[0] ? unwrapExpr(expr.arguments[0]) : undefined;
      if (firstArg && ts.isObjectLiteralExpression(firstArg) && readBooleanProp(firstArg, "redactResponse") === false) {
        return { ...builtin, effectKind: "observer" };
      }
      return refineBuiltinMetadataWithFactoryArgs(leaf, builtin, options.factoryArgs);
    }
    return { ...builtin };
  }

  if (
    leaf !== "defineStaticAspect"
    && leaf !== "defineBoundaryAdvice"
    && leaf !== "defineStaticAspectFactory"
    && leaf !== "defineInjectableAspect"
    && leaf !== "defineInjectableAspectFactory"
  ) {
    return {};
  }

  const metaArg = expr.arguments[0] ? unwrapExpr(expr.arguments[0]) : undefined;
  if (!metaArg || !ts.isObjectLiteralExpression(metaArg)) {
    return leaf === "defineInjectableAspect" || leaf === "defineInjectableAspectFactory"
      ? { diScope: "application", deps: [], dependencyOptions: [] }
      : {};
  }

  const sf = metaArg.getSourceFile();
  const rawEffectKind = readStringProp(metaArg, "effectKind");
  let effectKind: AspectEffectKind | undefined =
    rawEffectKind && VALID_EFFECT_KINDS.has(rawEffectKind as AspectEffectKind)
      ? (rawEffectKind as AspectEffectKind)
      : undefined;
  if (leaf === "defineBoundaryAdvice") {
    effectKind = hasObjectMemberNamed(metaArg, "before") ? "guard" : "observer";
  }

  const rawRole = readStringProp(metaArg, "role");
  const role = rawRole && VALID_ROLES.has(rawRole as AspectSemanticRole)
    ? (rawRole as AspectSemanticRole)
    : undefined;
  const rawOptionsStrategy = readStringProp(metaArg, "optionsStrategy");
  const optionsStrategy: AspectOptionsStrategy | undefined =
    rawOptionsStrategy === "replace" || rawOptionsStrategy === "merge"
      ? rawOptionsStrategy
      : undefined;
  const inheritable = readBooleanProp(metaArg, "inheritable");
  const experimentalRaw = readStringProp(metaArg, "experimental")?.trim();
  const experimental = experimentalRaw && experimentalRaw.length > 0 ? experimentalRaw : undefined;
  const internal = extractInternalVisibilityFromMetaObject(metaArg, "internal");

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
  const statefulProp = getObjProp(metaArg, "stateful");
  const statefulReason = statefulProp && ts.isObjectLiteralExpression(statefulProp)
    ? readStringProp(statefulProp, "reason")?.trim()
    : undefined;
  const stateful = statefulReason ? { reason: statefulReason } : undefined;
  const intrinsicRequires = parseRequiresArray(metaArg, sf, options.projectRoot);
  const intrinsicConflictsWith = readStringArrayProp(metaArg, "conflictsWith");

  let diFields: Pick<ExtractedAspectIntrinsicMeta, "diScope" | "deps" | "dependencyOptions"> = {};
  if (leaf === "defineInjectableAspect" || leaf === "defineInjectableAspectFactory") {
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

  let innerFactoryMeta: ExtractedAspectIntrinsicMeta = {};
  if (leaf === "defineStaticAspectFactory" && expr.arguments[1]) {
    const callbackArg = unwrapExpr(expr.arguments[1]);
    if (ts.isArrowFunction(callbackArg) || ts.isFunctionExpression(callbackArg)) {
      const ret = extractReturnedExpressionFromFunction(callbackArg);
      if (ret) {
        innerFactoryMeta = await extractStaticAspectMetadataFromExpression(ret, options);
      }
    }
  }

  return {
    ...innerFactoryMeta,
    ...(effectKind ? { effectKind } : {}),
    ...(role ? { role } : {}),
    ...(optionsStrategy ? { optionsStrategy } : {}),
    ...(inheritable !== undefined ? { inheritable } : {}),
    ...(experimental ? { experimental } : {}),
    ...(internal ? { internal } : {}),
    ...(intrinsicOrder ? { intrinsicOrder } : {}),
    ...(intrinsicEligibility ? { intrinsicEligibility } : {}),
    ...(intrinsicTargetContract ? { intrinsicTargetContract } : {}),
    ...(intrinsicRequires ? { intrinsicRequires } : {}),
    ...(intrinsicConflictsWith ? { intrinsicConflictsWith } : {}),
    ...(stateful ? { stateful } : {}),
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
 * `fabrics`, colocated `moduleFabric`, and transitive `requires` resolution).
 */
export async function extractStaticAspectMetadataForSpec(input: {
  readonly symbolName: string;
  readonly importModule?: string;
  readonly resolvedLocalFile?: string;
  readonly projectRoot: string;
  readonly factoryArgs?: readonly StaticAspectJsonValue[];
}): Promise<ExtractedAspectIntrinsicMeta> {
  if (
    input.importModule === "@supacloud/app/aspects"
    || input.importModule === "@supacloud/app"
    || input.importModule === "@supacloud/app/core"
    || input.importModule === "@supacloud/app/execution"
  ) {
    const builtin = BUILTIN_ASPECT_INTRINSIC_META[input.symbolName];
    return builtin
      ? refineBuiltinMetadataWithFactoryArgs(input.symbolName, builtin, input.factoryArgs)
      : {};
  }
  if (!input.resolvedLocalFile || !existsSync(input.resolvedLocalFile)) {
    return {};
  }

  const visited = new Set<string>();
  const exprOpts = {
    projectRoot: input.projectRoot,
    ...(input.factoryArgs !== undefined ? { factoryArgs: input.factoryArgs } : {}),
  };

  const inspectFile = async (absFile: string, targetSymbol: string): Promise<ExtractedAspectIntrinsicMeta> => {
    const key = `${absFile}::${targetSymbol}`;
    if (visited.has(key)) return {};
    visited.add(key);

    const content = await readFile(absFile, "utf8");
    const ast = await ts.createSourceFile(absFile, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const localDecls = new Map<string, ts.VariableDeclaration>();
    const localFuncs = new Map<string, ts.FunctionDeclaration>();
    const imports = collectFileImportBindings(ast);

    for (const stmt of ast.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text) {
        localFuncs.set(stmt.name.text, stmt);
      }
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
              const builtin = BUILTIN_ASPECT_INTRINSIC_META[origName];
              return builtin
                ? refineBuiltinMetadataWithFactoryArgs(origName, builtin, input.factoryArgs)
                : {};
            }
          } else {
            const localFn = localFuncs.get(origName);
            if (localFn) {
              return await extractStaticAspectMetadataFromDeclarationOrExpression(localFn, exprOpts);
            }
            const local = localDecls.get(origName);
            if (local?.initializer) {
              return await extractStaticAspectMetadataFromExpression(local.initializer, exprOpts);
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

    const foundFn = localFuncs.get(targetSymbol);
    if (foundFn) {
      const extracted = await extractStaticAspectMetadataFromDeclarationOrExpression(foundFn, exprOpts);
      if (
        Object.keys(extracted).length === 0
        && /^create[A-Z].*ContractAspect$/.test(targetSymbol)
        && foundFn.body?.getText(ast).includes("CompiledContractError")
      ) {
        return { effectKind: "guard", role: "contract" };
      }
      return extracted;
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
            const builtin = BUILTIN_ASPECT_INTRINSIC_META[imp.exportedName];
            return builtin
              ? refineBuiltinMetadataWithFactoryArgs(imp.exportedName, builtin, input.factoryArgs)
              : {};
          }
        }
      }
      return await extractStaticAspectMetadataFromExpression(foundDecl.initializer, exprOpts);
    }
    return {};
  };

  return await inspectFile(input.resolvedLocalFile, input.symbolName);
}
