import * as ts from "@supacloud/db/typescript";
import type { AspectRefNode, AspectSkipNode, ControllerFabricNode, ControllerNode, DependencyOptions, DiagnosticSuppressionNode, EffectErrorMappingNode, EffectRouteNode, HandlerParamNode, FunctionalInjectNode, ProviderNode, RouteNode, Scope } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";
import { isJobContextToken, isRequestContextToken, joinRoutePaths } from "./util";
import { routeReturnProvenanceKey, routeSchemaGraphKey } from "./route-schema-aot";
import { extractRouteReturnProvenance, type RouteStreamProvenanceMode } from "./analyze-provenance";
import {
  type AnalysisContext,
  type CallExpression,
  type ClassDeclaration,
  type Expression,
  type ObjectLiteralExpression,
  ROUTE_DECORATORS,
  type SourceFile,
  arrayProp,
  booleanLiteralProp,
  booleanProp,
  canonicalRouteResponseSelector,
  classDeps,
  collectInheritedClassAspects,
  decoratorArguments,
  decoratorName,
  decoratorsOf,
  descendantsOfKind,
  extractClassHeritageContract,
  findDecorator,
  getProp,
  hasDestroyHook,
  hasInitHook,
  hasMethod,
  importPathOf,
  invalidBooleanProp,
  isOpaqueSchema,
  isRouteResponseSelector,
  lineOf,
  modulePath,
  nodeText,
  numberLiteralProp,
  parameterName,
  parseAspectRefs,
  parseBindingOptions,
  parseControllerFabric,
  parseInjectableOptions,
  parseInlineContracts,
  parseObjectLiteralValues,
  parseRequirePermissionDecorator,
  parseScopeProp,
  parseSkipAspects,
  parseSuppressDiagnostics,
  propertyName,
  recordStaticRouteSchema,
  resolveDeclaration,
  resolveScope,
  sourcePath,
  stringLiteralProp,
  tokenNameOf,
  tokenText,
  unwrapForwardRef,
  variableName,
  warn,
} from "./analyze-helpers";

export async function resolveStaticObjectLiteral(
  input: Expression | undefined,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<ObjectLiteralExpression | undefined> {
  if (!input || seen.has(input)) return undefined;
  seen.add(input);
  if (ts.isAsExpression(input) || ts.isSatisfiesExpression(input) || ts.isParenthesizedExpression(input)) {
    return (await resolveStaticObjectLiteral(input.expression, ctx, seen));
  }
  if (ts.isIdentifier(input)) {
    const declaration = (await resolveDeclaration(input, ctx)).find(ts.isVariableDeclaration);
    return declaration?.initializer
      ? (await resolveStaticObjectLiteral(declaration.initializer, ctx, seen))
      : undefined;
  }
  if (ts.isCallExpression(input)) {
    const expressionName = nodeText(input.expression);
    if (expressionName === "defineRouteContract" || expressionName.endsWith(".defineRouteContract")) {
      return (await resolveStaticObjectLiteral(input.arguments[0], ctx, seen));
    }
    return undefined;
  }
  return ts.isObjectLiteralExpression(input) ? input : undefined;
}

/** Resolves an array literal passed inline, through a const, or through `as const` / satisfies. */
export async function resolveStaticArrayLiteral(
  input: Expression | undefined,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<ts.ArrayLiteralExpression | undefined> {
  if (!input || seen.has(input)) return undefined;
  seen.add(input);
  if (ts.isAsExpression(input) || ts.isSatisfiesExpression(input) || ts.isParenthesizedExpression(input)) {
    return (await resolveStaticArrayLiteral(input.expression, ctx, seen));
  }
  if (ts.isIdentifier(input)) {
    const declaration = (await resolveDeclaration(input, ctx)).find(ts.isVariableDeclaration);
    const list = declaration?.parent;
    const isConst = Boolean(list && ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0);
    return isConst && declaration?.initializer
      ? (await resolveStaticArrayLiteral(declaration.initializer, ctx, seen))
      : undefined;
  }
  return ts.isArrayLiteralExpression(input) ? input : undefined;
}

export const BUILTIN_STANDARD_EFFECT_ERRORS: readonly EffectErrorMappingNode[] = [
  { tag: "AUTHENTICATION_REQUIRED", status: 401, code: "AUTHENTICATION_REQUIRED" },
  { tag: "FEATURE_CONTEXT_REQUIRED", status: 401, code: "FEATURE_CONTEXT_REQUIRED" },
  { tag: "PERMISSION_DENIED", status: 403, code: "PERMISSION_DENIED" },
  { tag: "COMMAND_REJECTED", status: 403, code: "COMMAND_REJECTED" },
  { tag: "COMMAND_INPUT_INVALID", status: 400, code: "COMMAND_INPUT_INVALID" },
  { tag: "FEATURE_NOT_FOUND", status: 404, code: "FEATURE_NOT_FOUND" },
  { tag: "VERSION_CONFLICT", status: 409, code: "VERSION_CONFLICT" },
  { tag: "FEATURE_TRANSITION_CONFLICT", status: 409, code: "FEATURE_TRANSITION_CONFLICT" },
  { tag: "COMMAND_IDEMPOTENCY_CONFLICT", status: 409, code: "COMMAND_IDEMPOTENCY_CONFLICT" },
  { tag: "FEATURE_ENTITY_RESULT_MISMATCH", status: 409, code: "FEATURE_ENTITY_RESULT_MISMATCH" },
  { tag: "FEATURE_OPERATION_RESULT_MISMATCH", status: 409, code: "FEATURE_OPERATION_RESULT_MISMATCH" },
  { tag: "COMMAND_RECEIPT_INVALID", status: 409, code: "COMMAND_RECEIPT_INVALID" },
  { tag: "PAYLOAD_TOO_LARGE", status: 413, code: "PAYLOAD_TOO_LARGE" },
  { tag: "UNSUPPORTED_MEDIA_TYPE", status: 415, code: "UNSUPPORTED_MEDIA_TYPE" },
  { tag: "COMMAND_OUTCOME_UNKNOWN", status: 503, code: "COMMAND_OUTCOME_UNKNOWN", outcomeUnknown: true },
  { tag: "COMMAND_UNAVAILABLE", status: 503, code: "COMMAND_UNAVAILABLE" },
  { tag: "FEATURE_ADAPTER_UNAVAILABLE", status: 503, code: "FEATURE_ADAPTER_UNAVAILABLE" },
];

export function unwrapStaticExpression(expr: Expression): Expression {
  let current = expr;
  while (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

export function parseErrorMappingLiteral(
  errorExpr: Expression,
  routeHandler: string,
  file: string,
  ctx: AnalysisContext,
): EffectErrorMappingNode | undefined {
  if (!ts.isObjectLiteralExpression(errorExpr)) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorExpr),
      message: `Route ${routeHandler} effect.errors entries must be object literals.`,
    });
    return undefined;
  }
  const tag = stringLiteralProp(errorExpr, "tag");
  const code = stringLiteralProp(errorExpr, "code");
  const status = numberLiteralProp(errorExpr, "status");
  const message = stringLiteralProp(errorExpr, "message");
  const codeFromError = booleanLiteralProp(errorExpr, "codeFromError");
  const messageFromError = booleanLiteralProp(errorExpr, "messageFromError");
  const statusFromError = booleanLiteralProp(errorExpr, "statusFromError");
  const retryable = booleanLiteralProp(errorExpr, "retryable");
  const outcomeUnknown = booleanLiteralProp(errorExpr, "outcomeUnknown");
  if (invalidBooleanProp(errorExpr, "codeFromError")
    || invalidBooleanProp(errorExpr, "messageFromError")
    || invalidBooleanProp(errorExpr, "statusFromError")
    || invalidBooleanProp(errorExpr, "retryable")
    || invalidBooleanProp(errorExpr, "outcomeUnknown")) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorExpr),
      message: `Route ${routeHandler} effect.errors instance flags must be boolean literals.`,
    });
    return undefined;
  }
  if (!tag || !code || status === undefined || !Number.isInteger(status) || status < 400 || status > 599) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorExpr),
      message: `Route ${routeHandler} effect.errors entries require tag, code and an HTTP status from 400 to 599.`,
    });
    return undefined;
  }
  return {
    tag,
    code,
    status,
    ...(message === undefined ? {} : { message }),
    ...(codeFromError === undefined ? {} : { codeFromError }),
    ...(messageFromError === undefined ? {} : { messageFromError }),
    ...(statusFromError === undefined ? {} : { statusFromError }),
    ...(retryable === undefined ? {} : { retryable }),
    ...(outcomeUnknown === undefined ? {} : { outcomeUnknown }),
  };
}

export async function resolveEffectErrorsExpression(
  errorsExpr: Expression,
  routeHandler: string,
  file: string,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<EffectErrorMappingNode[] | undefined> {
  if (seen.has(errorsExpr)) return undefined;
  seen.add(errorsExpr);
  const unwrapped = unwrapStaticExpression(errorsExpr);

  if (ts.isIdentifier(unwrapped)) {
    if (unwrapped.text === "STANDARD_GOVERNANCE_ERRORS" || unwrapped.text === "STANDARD_EFFECT_ERRORS") {
      return BUILTIN_STANDARD_EFFECT_ERRORS.map((entry) => ({ ...entry }));
    }
    const declaration = (await resolveDeclaration(unwrapped, ctx)).find(ts.isVariableDeclaration);
    const list = declaration?.parent;
    const isConst = Boolean(list && ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0);
    if (isConst && declaration?.initializer) {
      return resolveEffectErrorsExpression(declaration.initializer, routeHandler, file, ctx, seen);
    }
  }

  if (
    ts.isCallExpression(unwrapped)
    && ts.isIdentifier(unwrapped.expression)
    && (unwrapped.expression.text === "withStandardErrors" || unwrapped.expression.text === "mergeStandardEffectErrors")
  ) {
    if (unwrapped.arguments.length === 0) {
      return BUILTIN_STANDARD_EFFECT_ERRORS.map((entry) => ({ ...entry }));
    }
    if (unwrapped.arguments.length === 1) {
      const arg = unwrapped.arguments[0]!;
      const domainArray = await resolveStaticArrayLiteral(arg, ctx);
      if (!domainArray) {
        ctx.diagnostics.push({
          severity: "error",
          code: "invalid-effect-errors",
          errorCode: "SC3034",
          docsUrl: "https://supacloud.dev/errors/SC3034",
          file,
          line: lineOf(arg),
          message: `Route ${routeHandler} withStandardErrors(...) argument must be a static object array.`,
        });
        return undefined;
      }
      const byTag = new Map<string, EffectErrorMappingNode>();
      for (const entry of BUILTIN_STANDARD_EFFECT_ERRORS) byTag.set(entry.tag, { ...entry });
      const seenDomain = new Set<string>();
      for (const errorExpr of domainArray.elements) {
        const parsed = parseErrorMappingLiteral(errorExpr, routeHandler, file, ctx);
        if (!parsed) continue;
        if (seenDomain.has(parsed.tag)) {
          ctx.diagnostics.push({
            severity: "error",
            code: "invalid-effect-errors",
            errorCode: "SC3034",
            docsUrl: "https://supacloud.dev/errors/SC3034",
            file,
            line: lineOf(errorsExpr),
            message: `Route ${routeHandler} effect.errors must not contain duplicate tags.`,
            suggestion: "Map each tagged failure exactly once.",
          });
        }
        seenDomain.add(parsed.tag);
        byTag.set(parsed.tag, parsed);
      }
      return [...byTag.values()];
    }
  }

  const errorsArray = await resolveStaticArrayLiteral(errorsExpr, ctx);
  if (!errorsArray) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorsExpr),
      message: `Route ${routeHandler} effect.errors must be an object array or a const initialized with one.`,
    });
    return undefined;
  }

  const errors: EffectErrorMappingNode[] = [];
  for (const errorExpr of errorsArray.elements) {
    const parsed = parseErrorMappingLiteral(errorExpr, routeHandler, file, ctx);
    if (parsed) errors.push(parsed);
  }
  if (new Set(errors.map((entry) => entry.tag)).size !== errors.length) {
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-effect-errors",
      errorCode: "SC3034",
      docsUrl: "https://supacloud.dev/errors/SC3034",
      file,
      line: lineOf(errorsExpr),
      message: `Route ${routeHandler} effect.errors must not contain duplicate tags.`,
      suggestion: "Map each tagged failure exactly once.",
    });
  }
  return errors;
}

export async function routePolicyProperty(
  object: ObjectLiteralExpression,
  name: string,
  ctx: AnalysisContext,
  seen = new Set<ts.Node>(),
): Promise<{ value?: Expression; unresolved: boolean }> {
  if (seen.has(object)) return { unresolved: true };
  const ancestry = new Set(seen).add(object);
  let result: { value?: Expression; unresolved: boolean } = { unresolved: false };
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = (await resolveStaticObjectLiteral(property.expression, ctx));
      const nested = spread ? (await routePolicyProperty(spread, name, ctx, ancestry)) : { unresolved: true };
      if (nested.unresolved || nested.value !== undefined) result = nested;
    } else if (ts.isComputedPropertyName(property.name)) {
      result = { unresolved: true };
    } else if (propertyName(property.name) === name) {
      result = ts.isPropertyAssignment(property)
        ? { value: property.initializer, unresolved: false } : { unresolved: true };
    }
  }
  return result;
}


export function checkedRouteIdempotency(
  object: ObjectLiteralExpression,
  ctx: AnalysisContext,
  route: string,
): "required" | "none" | undefined {
  const expression = getProp(object, "idempotency");
  const value = stringLiteralProp(object, "idempotency");
  if (expression && value !== "required" && value !== "none") {
    const file = sourcePath(ctx.rootDir, expression.getSourceFile().fileName);
    ctx.diagnostics.push({
      severity: "error",
      code: "invalid-route-idempotency",
      errorCode: "SC3028",
      docsUrl: "https://supacloud.dev/errors/SC3028",
      message: `${route}.idempotency must be the explicit literal "required" or "none".`,
      file,
      line: lineOf(expression),
      suggestion: `Choose the intended idempotency policy explicitly; use "required" for replayable mutations or "none" for routes without that contract.`,
    });
  }
  return value === "required" || value === "none" ? value : undefined;
}

export function checkedRouteTags(
  expression: Expression | undefined,
  ctx: AnalysisContext,
  route: string,
  property: "tags" | "invalidateTags" = "tags",
): string[] | undefined {
  if (expression === undefined) return undefined;
  const example = property === "tags" ? "tags: [\"cases.list\"]" : "invalidateTags: [\"cases.list\"]";
  if (!ts.isArrayLiteralExpression(expression)
    || expression.elements.some((element) => !ts.isStringLiteral(element) || element.text.trim().length === 0)) {
    ctx.diagnostics.push({
      severity: "error",
      code: property === "tags" ? "invalid-route-tags" : "invalid-route-invalidate-tags",
      errorCode: "SC3029",
      docsUrl: "https://supacloud.dev/errors/SC3029",
      message: `${route}.${property} must be a static array of non-empty string literals.`,
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
      suggestion: `Declare stable cache tags explicitly, for example ${example}.`,
    });
    return undefined;
  }
  const tags = expression.elements.map((element) => (element as ts.StringLiteral).text);
  if (new Set(tags).size !== tags.length) {
    ctx.diagnostics.push({
      severity: "error",
      code: property === "tags" ? "duplicate-route-tags" : "duplicate-route-invalidate-tags",
      errorCode: "SC3030",
      docsUrl: "https://supacloud.dev/errors/SC3030",
      message: `${route}.${property} must not contain duplicate values.`,
      file: sourcePath(ctx.rootDir, expression.getSourceFile().fileName),
      line: lineOf(expression),
    });
  }
  return tags;
}

export async function parseProvider(
  el: Expression,
  exportsSet: Set<string>,
  ctx: AnalysisContext,
): Promise<ProviderNode | undefined> {
  const file = sourcePath(ctx.rootDir, el.getSourceFile().fileName);
  const line = lineOf(el);

  const unwrappedEl = unwrapForwardRef(el);
  // Bare class reference -> class provider, token = class name
  if (ts.isIdentifier(unwrappedEl)) {
    const decl = (await resolveDeclaration(unwrappedEl, ctx))[0];
    const cls = decl && ts.isClassDeclaration(decl) ? decl : undefined;
    const className = cls?.name?.text ?? unwrappedEl.text;
    const { deps, dependencyOptions, optionalDeps, selfDeps, skipSelfDeps, hostDeps, functionalInjects, missing } = cls
      ? await classDeps(cls, ctx)
      : { deps: [], dependencyOptions: [], optionalDeps: [], selfDeps: [], skipSelfDeps: [], hostDeps: [], functionalInjects: [], missing: false };
    const injectable = cls ? await parseInjectableOptions(cls, ctx) : undefined;
    const heritage = cls ? await extractClassHeritageContract(cls, ctx) : undefined;
    if (missing) {
      warn(ctx, "missing-deps", `provider ${className} 的部分构造依赖无法静态解析`, file, line);
    }
    return {
      token: className,
      tokenKind: "class",
      kind: "class",
      useClass: className,
      scope: (await resolveScope({ ...(cls ? { cls } : {}), tokenName: className }, ctx)),
      deps,
      ...(dependencyOptions.length > 0 ? { dependencyOptions } : {}),
      ...(optionalDeps.length > 0 ? { optionalDeps } : {}),
      ...(selfDeps.length > 0 ? { selfDeps } : {}),
      ...(skipSelfDeps.length > 0 ? { skipSelfDeps } : {}),
      ...(hostDeps.length > 0 ? { hostDeps } : {}),
      ...(functionalInjects.length > 0 ? { functionalInjects } : {}),
      ...(injectable?.providedIn ? { providedIn: injectable.providedIn } : {}),
      ...(injectable?.experimental ? { experimental: injectable.experimental } : {}),
      ...(cls && hasDestroyHook(cls) ? { hasOnDestroy: true } : {}),
      ...(cls && hasInitHook(cls) ? { hasOnInit: true } : {}),
      ...(heritage ?? {}),
      exported: exportsSet.has(className),
      file,
      line,
      ...(cls ? { importPath: modulePath(ctx.rootDir, cls.getSourceFile().fileName) } : {}),
    };
  }

  if (!ts.isObjectLiteralExpression(el)) return undefined;
  const provideExpr = getProp(el, "provide");
  if (!provideExpr) return undefined;
  const { name: token, kind: tokenKind } = (await tokenNameOf(provideExpr, ctx));
  const explicitScope = parseScopeProp(el);
  const explicitDeps = (await ts.asyncMap(arrayProp(el, "deps"), async (d) => (await tokenNameOf(d, ctx)).name));
  const multi = booleanProp(el, "multi");

  const useClassExpr = getProp(el, "useClass");
  const useValueExpr = getProp(el, "useValue");
  const useFactoryExpr = getProp(el, "useFactory");
  const useExistingExpr = getProp(el, "useExisting");

  if (useClassExpr) {
    const unwrappedClass = unwrapForwardRef(useClassExpr);
    const decl = ts.isIdentifier(unwrappedClass) ? (await resolveDeclaration(unwrappedClass, ctx))[0] : undefined;
    const cls = decl && ts.isClassDeclaration(decl) ? decl : undefined;
    const useClass = cls?.name?.text ?? nodeText(unwrappedClass);
    let deps = explicitDeps;
    let dependencyOptions: DependencyOptions[] = [];
    let optionalDeps: string[] = [];
    let selfDeps: string[] = [];
    let skipSelfDeps: string[] = [];
    let hostDeps: string[] = [];
    let functionalInjects: FunctionalInjectNode[] = [];
    if (cls) {
      const result = (await classDeps(cls, ctx));
      if (deps.length === 0) {
        deps = result.deps;
        dependencyOptions = result.dependencyOptions;
        optionalDeps = result.optionalDeps;
        selfDeps = result.selfDeps;
        skipSelfDeps = result.skipSelfDeps;
        hostDeps = result.hostDeps;
      } else {
        dependencyOptions = deps.map((_, index) => result.dependencyOptions[index] ?? {});
        optionalDeps = result.optionalDeps.filter((dep) => deps.includes(dep));
        selfDeps = result.selfDeps.filter((dep) => deps.includes(dep));
        skipSelfDeps = result.skipSelfDeps.filter((dep) => deps.includes(dep));
        hostDeps = result.hostDeps.filter((dep) => deps.includes(dep));
      }
      functionalInjects = result.functionalInjects;
      if (result.missing) {
        warn(ctx, "missing-deps", `provider ${token} (useClass ${useClass}) 的部分构造依赖无法静态解析`, file, line);
      }
    }
    const injectable = cls ? await parseInjectableOptions(cls, ctx) : undefined;
    const heritage = cls ? await extractClassHeritageContract(cls, ctx) : undefined;
    await validateProviderCompatibility(provideExpr, useClassExpr, "class", token, ctx, file, line, multi === true);
    return {
      token,
      tokenKind,
      kind: "class",
      useClass,
      scope: (await resolveScope({
        ...(explicitScope ? { explicit: explicitScope } : {}), ...(cls ? { cls } : {}), tokenName: token,
      }, ctx)),
      deps,
      ...(dependencyOptions.length > 0 ? { dependencyOptions } : {}),
      ...(optionalDeps.length > 0 ? { optionalDeps } : {}),
      ...(selfDeps.length > 0 ? { selfDeps } : {}),
      ...(skipSelfDeps.length > 0 ? { skipSelfDeps } : {}),
      ...(hostDeps.length > 0 ? { hostDeps } : {}),
      ...(functionalInjects.length > 0 ? { functionalInjects } : {}),
      ...(multi === undefined ? {} : { multi }),
      ...(injectable?.providedIn ? { providedIn: injectable.providedIn } : {}),
      ...(injectable?.experimental ? { experimental: injectable.experimental } : {}),
      ...(cls && hasMethod(cls, "onDestroy") ? { hasOnDestroy: true } : {}),
      ...(cls && hasInitHook(cls) ? { hasOnInit: true } : {}),
      ...(heritage ?? {}),
      exported: exportsSet.has(token),
      file,
      line,
      ...(cls ? { importPath: modulePath(ctx.rootDir, cls.getSourceFile().fileName) } : {}),
    };
  }

  if (useValueExpr) {
    await validateProviderCompatibility(provideExpr, useValueExpr, "value", token, ctx, file, line, multi === true);
    const importPath = ts.isIdentifier(useValueExpr) ? await importPathOf(useValueExpr, ctx) : undefined;
    return {
      token,
      tokenKind,
      kind: "value",
      useValueExpr: nodeText(useValueExpr),
      scope: (await resolveScope({ ...(explicitScope ? { explicit: explicitScope } : {}), tokenName: token }, ctx)),
      deps: [],
      ...(multi === undefined ? {} : { multi }),
      exported: exportsSet.has(token),
      file,
      line,
      ...(importPath === undefined ? {} : { importPath }),
    };
  }

  if (useFactoryExpr) {
    const factoryName = ts.isIdentifier(useFactoryExpr)
      ? await (async () => {
          const decl = (await resolveDeclaration(useFactoryExpr, ctx))[0];
          return decl && (ts.isFunctionDeclaration(decl) || ts.isVariableDeclaration(decl))
            ? (ts.isFunctionDeclaration(decl) ? decl.name?.text : variableName(decl)) ?? useFactoryExpr.text
            : useFactoryExpr.text;
        })()
      : nodeText(useFactoryExpr);
    await validateProviderCompatibility(provideExpr, useFactoryExpr, "factory", token, ctx, file, line, multi === true);
    const importPath = ts.isIdentifier(useFactoryExpr) ? await importPathOf(useFactoryExpr, ctx) : undefined;
    return {
      token,
      tokenKind,
      kind: "factory",
      useFactoryName: factoryName,
      scope: (await resolveScope({ ...(explicitScope ? { explicit: explicitScope } : {}), tokenName: token }, ctx)),
      deps: explicitDeps,
      ...(multi === undefined ? {} : { multi }),
      exported: exportsSet.has(token),
      file,
      line,
      ...(importPath === undefined ? {} : { importPath }),
    };
  }

  if (useExistingExpr) {
    const target = (await tokenNameOf(useExistingExpr, ctx)).name;
    await validateProviderCompatibility(provideExpr, useExistingExpr, "existing", token, ctx, file, line, multi === true);
    return {
      token,
      tokenKind,
      kind: "existing",
      useExisting: target,
      scope: (await resolveScope({ ...(explicitScope ? { explicit: explicitScope } : {}), tokenName: token }, ctx)),
      deps: [target],
      ...(multi === undefined ? {} : { multi }),
      exported: exportsSet.has(token),
      file,
      line,
    };
  }

  return undefined;
}

/**
 * Expands Angular-style standalone provider helpers into ordinary provider
 * expressions before graph analysis. The generated application still contains
 * only direct static providers.
 */
export async function expandProviderExpressions(
  expressions: readonly Expression[],
  ctx: AnalysisContext,
  seen = new Set<string>(),
): Promise<Expression[]> {
  const result: Expression[] = [];
  for (const expression of expressions) {
    if (ts.isSpreadElement(expression)) {
      result.push(...(await expandProviderExpressions([expression.expression], ctx, seen)));
      continue;
    }
    if (ts.isIdentifier(expression)) {
      const declaration = (await resolveDeclaration(expression, ctx))[0];
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        const key = `${declaration.getSourceFile().fileName}:${declaration.pos}`;
        if (seen.has(key)) continue;
        const initializer = declaration.initializer;
        if (ts.isCallExpression(initializer) && isProviderHelper(initializer, "makeEnvironmentProviders")) {
          const nested = initializer.arguments[0];
          if (nested && ts.isArrayLiteralExpression(nested)) {
            seen.add(key);
            result.push(...(await expandProviderExpressions([...nested.elements], ctx, seen)));
            seen.delete(key);
            continue;
          }
        }
      }
    }
    if (ts.isCallExpression(expression) && isProviderHelper(expression, "makeEnvironmentProviders")) {
      const nested = expression.arguments[0];
      if (nested && ts.isArrayLiteralExpression(nested)) {
        result.push(...(await expandProviderExpressions([...nested.elements], ctx, seen)));
        continue;
      }
    }
    result.push(expression);
  }
  return result;
}

export function isProviderHelper(expression: ts.CallExpression, name: string): boolean {
  return nodeText(expression.expression).split(".").pop() === name;
}

export async function parseFunctionalProvider(
  expression: Expression,
  exportsSet: Set<string>,
  ctx: AnalysisContext,
): Promise<ProviderNode[] | undefined> {
  if (!ts.isCallExpression(expression)) return undefined;
  const helper = nodeText(expression.expression).split(".").pop();
  const args = expression.arguments;
  const file = sourcePath(ctx.rootDir, expression.getSourceFile().fileName);
  const line = lineOf(expression);

  if (helper === "provideToken") {
    const tokenExpr = args[0];
    const valueExpr = args[1];
    if (!tokenExpr || !valueExpr) return [];
    const { name: token, kind: tokenKind } = (await tokenNameOf(tokenExpr, ctx));
    (await validateProviderCompatibility(tokenExpr, valueExpr, "value", token, ctx, file, line));
    const importPath = ts.isIdentifier(valueExpr) ? (await importPathOf(valueExpr, ctx)) : undefined;
    return [{
      token,
      tokenKind,
      kind: "value",
      useValueExpr: nodeText(valueExpr),
      scope: (await resolveScope({ tokenName: token }, ctx)),
      deps: [],
      exported: exportsSet.has(token),
      file,
      line,
      ...(importPath === undefined ? {} : { importPath }),
    }];
  }

  if (helper === "provideAppInitializer" || helper === "provideEnvironmentInitializer") {
    const initializer = args[0];
    if (!initializer) return [];
    const token = helper === "provideAppInitializer" ? "APP_INITIALIZER" : "ENVIRONMENT_INITIALIZER";
    const importPath = ts.isIdentifier(initializer) ? (await importPathOf(initializer, ctx)) : undefined;
    return [{
      token,
      tokenKind: "injection-token",
      kind: "value",
      useValueExpr: nodeText(initializer),
      scope: "application",
      deps: [],
      multi: true,
      exported: false,
      file,
      line,
      ...(importPath === undefined ? {} : { importPath }),
    }];
  }

  if (helper === "provideRouter") {
    const providers: ProviderNode[] = [];
    const routes = args[0];
    if (routes) {
      const importPath = ts.isIdentifier(routes) ? (await importPathOf(routes, ctx)) : undefined;
      providers.push({
        token: "ROUTE_CONFIG",
        tokenKind: "injection-token",
        kind: "value",
        useValueExpr: nodeText(routes),
        scope: "application",
        deps: [],
        exported: false,
        file,
        line,
        ...(importPath === undefined ? {} : { importPath }),
      });
    }
    for (const feature of args.slice(1)) {
      if (!ts.isCallExpression(feature)) continue;
      const featureName = nodeText(feature.expression).split(".").pop();
      if (featureName === "withRouterConfig" && feature.arguments[0]) {
        providers.push({
          token: "ROUTER_CONFIGURATION",
          tokenKind: "injection-token",
          kind: "value",
          useValueExpr: nodeText(feature.arguments[0]),
          scope: "application",
          deps: [],
          exported: false,
          file,
          line,
        });
      } else if (featureName === "withTitleStrategy" && feature.arguments[0]) {
        const strategy = feature.arguments[0];
        const isClass = ts.isIdentifier(strategy) && Boolean((await resolveDeclaration(strategy, ctx))
          .find((declaration) => ts.isClassDeclaration(declaration)));
        const importPath = ts.isIdentifier(strategy) ? (await importPathOf(strategy, ctx)) : undefined;
        providers.push({
          token: "TITLE_STRATEGY",
          tokenKind: "injection-token",
          kind: isClass ? "class" : "value",
          ...(isClass ? { useClass: nodeText(strategy) } : { useValueExpr: nodeText(strategy) }),
          scope: "application",
          deps: [],
          exported: false,
          file,
          line,
          ...(importPath === undefined ? {} : { importPath }),
        });
      }
    }
    return providers;
  }

  if (helper === "provideHttpClient") {
    const providers: ProviderNode[] = [{
      token: "HttpClient",
      tokenKind: "class",
      kind: "class",
      useClass: "HttpClient",
      scope: "application",
      deps: ["HTTP_CLIENT_CONFIG", "HTTP_INTERCEPTORS"],
      optionalDeps: ["HTTP_CLIENT_CONFIG", "HTTP_INTERCEPTORS"],
      exported: false,
      file,
      line,
      importModule: "@supacloud/app",
    }];
    for (const feature of args) {
      if (!ts.isCallExpression(feature)) continue;
      const featureName = nodeText(feature.expression).split(".").pop();
      if (featureName === "withInterceptors") {
        for (const interceptorArg of feature.arguments) {
          const values = ts.isArrayLiteralExpression(interceptorArg)
            ? [...interceptorArg.elements]
            : [interceptorArg];
          for (const value of values) {
            const importPath = ts.isIdentifier(value) ? (await importPathOf(value, ctx)) : undefined;
            providers.push({
              token: "HTTP_INTERCEPTORS",
              tokenKind: "injection-token",
              kind: "value",
              useValueExpr: nodeText(value),
              scope: "application",
              deps: [],
              multi: true,
              exported: false,
              file,
              line,
              ...(importPath === undefined ? {} : { importPath }),
            });
          }
        }
      } else if (featureName === "withFetch" && feature.arguments.length > 0) {
        warn(
          ctx,
          "unsupported-provider-helper",
          "provideHttpClient(withFetch(customFetch)) 需要显式声明 HTTP_CLIENT_CONFIG provider 才能保持静态生成",
          file,
          line,
        );
      }
    }
    return providers;
  }

  return undefined;
}

/**
 * Validates Angular-style provider contracts during compilation. The emitted
 * application still uses static factories and never performs runtime type
 * inspection or dynamic dependency resolution.
 */
export async function validateProviderCompatibility(
  provideExpr: Expression,
  implementationExpr: Expression,
  kind: "class" | "value" | "factory" | "existing",
  tokenName: string,
  ctx: AnalysisContext,
  file: string,
  line: number,
  multi = false,
): Promise<void> {
  const contract = await providerTokenValueType(provideExpr, ctx);
  const expected = multi && contract ? ((await ctx.checker.getIndexTypeOfType(contract, ts.IndexKind.Number)) ?? contract) : contract;
  const actual = await providerImplementationType(implementationExpr, kind, ctx);
  if (!expected || !actual || isUnknownOrAny(expected) || isUnknownOrAny(actual)) return;
  if ((await ctx.checker.isTypeAssignableTo(actual, expected))) return;

  const providerKind = kind === "class" ? "useClass" : `use${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
  ctx.diagnostics.push({
    severity: "error",
    code: "provider-type-mismatch",
    message: `Provider '${tokenName}' 的 ${providerKind} 类型不满足 Token 契约：需要 ${(await ctx.checker.typeToString(expected, provideExpr))}，实际为 ${(await ctx.checker.typeToString(actual, implementationExpr))}`,
    file,
    line,
    errorCode: "SC2010",
    docsUrl: "https://supacloud.dev/errors/SC2010",
  });
}

export async function providerTokenValueType(expr: Expression, ctx: AnalysisContext): Promise<ts.Type | undefined> {
  const type = (await ctx.checker.getTypeAtLocation(expr));
  const typeArguments = (await typeArgumentsOf(type, ctx));
  if (typeArguments.length > 0) return typeArguments[0];

  if (ts.isIdentifier(expr)) {
    const declaration = (await resolveDeclaration(expr, ctx))[0];
    if (declaration && ts.isClassDeclaration(declaration)) {
      return (await declaredClassType(declaration, ctx));
    }
  }
  return undefined;
}

export async function providerImplementationType(
  expr: Expression,
  kind: "class" | "value" | "factory" | "existing",
  ctx: AnalysisContext,
): Promise<ts.Type | undefined> {
  if (kind === "class" || kind === "existing") {
    if (ts.isIdentifier(expr)) {
      const declaration = (await resolveDeclaration(expr, ctx))[0];
      if (declaration && ts.isClassDeclaration(declaration)) {
        return (await declaredClassType(declaration, ctx));
      }
    }
    const type = (await ctx.checker.getTypeAtLocation(expr));
    const typeArguments = (await typeArgumentsOf(type, ctx));
    return typeArguments.length > 0 ? typeArguments[0] : undefined;
  }

  if (kind === "factory") {
    const type = (await ctx.checker.getTypeAtLocation(expr));
    const signature = (await ctx.checker.getSignaturesOfType(type, ts.SignatureKind.Call))[0];
    return (await signature?.getReturnType());
  }

  return (await ctx.checker.getTypeAtLocation(expr));
}

export async function declaredClassType(declaration: ClassDeclaration, ctx: AnalysisContext): Promise<ts.Type | undefined> {
  const name = declaration.name;
  if (!name) return undefined;
  const symbol = (await ctx.checker.getSymbolAtLocation(name));
  return symbol ? (await ctx.checker.getDeclaredTypeOfSymbol(symbol)) : undefined;
}

export async function typeArgumentsOf(type: ts.Type, ctx: AnalysisContext): Promise<readonly ts.Type[]> {
  // TS 7 may expose an imported alias without reporting it as a type reference.
  const argumentsFromChecker = isTypeReference(type)
    ? await ctx.checker.getTypeArguments(type)
    : [];
  if (argumentsFromChecker.length > 0) return argumentsFromChecker;
  return await type.getAliasTypeArguments();
}

export function isTypeReference(type: ts.Type): type is ts.TypeReference {
  return type.isTypeReference();
}

export async function effectTypeArgumentsOf(
  type: ts.Type | undefined,
  ctx: AnalysisContext,
): Promise<readonly [ts.Type, ts.Type, ts.Type] | undefined> {
  if (!type) return undefined;
  const reference = isTypeReference(type) ? type : undefined;
  const target = await reference?.getTarget() ?? type;
  const symbol = (await target.getAliasSymbol()) ?? (await target.getSymbol());
  const text = (await ctx.checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation));
  if (symbol?.name !== "Effect" && !/^(?:Effect\.)?Effect</.test(text)) return undefined;
  const args = (await typeArgumentsOf(type, ctx));
  return args.length >= 3
    ? [args[0]!, args[1]!, args[2]!]
    : undefined;
}

export async function effectTypeName(type: ts.Type, location: ts.Node, ctx: AnalysisContext): Promise<string> {
  return (await ctx.checker.typeToString(type, location, ts.TypeFormatFlags.NoTruncation));
}

export function stringLiteralTypeValue(type: ts.Type): string | undefined {
  return (type.flags & ts.TypeFlags.StringLiteral) !== 0
    ? (type as ts.StringLiteralType).value
    : undefined;
}

export async function effectFailureTags(
  type: ts.Type,
  location: ts.Node,
  ctx: AnalysisContext,
): Promise<{ tags: string[]; invalid: boolean }> {
  if ((type.flags & ts.TypeFlags.Never) !== 0) return { tags: [], invalid: false };
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return { tags: [], invalid: true };
  }
  if (type.isUnionType()) {
    return (await ts.asyncReduce<ts.Type, { tags: string[]; invalid: boolean }>((await type.getTypes()),
      async (result, part) => {
        const next = (await effectFailureTags(part, location, ctx));
        result.tags.push(...next.tags);
        result.invalid ||= next.invalid;
        return result;
      },
      { tags: [], invalid: false },
    ));
  }
  const apparent = (await ctx.checker.getApparentType(type));
  for (const propertyName of ["_tag", "tag"]) {
    const property = (await ctx.checker.getPropertyOfType(apparent, propertyName));
    if (!property) continue;
    const propertyType = (await ctx.checker.getTypeOfSymbolAtLocation(property, location));
    const tag = stringLiteralTypeValue(propertyType);
    if (tag) return { tags: [tag], invalid: false };
    if (propertyType.isUnionType()) {
      const unionMembers = (await propertyType.getTypes());
      const memberTags = unionMembers
        .map(stringLiteralTypeValue)
        .filter((v: string | undefined): v is string => v !== undefined);
      if (memberTags.length === unionMembers.length && memberTags.length > 0) {
        return { tags: memberTags, invalid: false };
      }
    }
  }
  return { tags: [], invalid: true };
}

export async function effectEnvironmentNames(
  type: ts.Type,
  location: ts.Node,
  ctx: AnalysisContext,
): Promise<{ names: string[]; invalid: boolean }> {
  if ((type.flags & ts.TypeFlags.Never) !== 0) return { names: [], invalid: false };
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return { names: [], invalid: true };
  }
  if (type.isUnionType() || type.isIntersectionType()) {
    return (await ts.asyncReduce<ts.Type, { names: string[]; invalid: boolean }>((await type.getTypes()),
      async (result, part) => {
        const next = (await effectEnvironmentNames(part, location, ctx));
        result.names.push(...next.names);
        result.invalid ||= next.invalid;
        return result;
      },
      { names: [], invalid: false },
    ));
  }
  const literal = stringLiteralTypeValue(type);
  if (literal) return { names: [literal], invalid: false };
  const symbolName = (await type.getSymbol())?.name;
  if (symbolName && symbolName !== "__type" && symbolName !== "__object") {
    return { names: [symbolName], invalid: false };
  }
  const text = (await effectTypeName(type, location, ctx)).trim();
  if (text && text !== "object") return { names: [text], invalid: false };
  return { names: [], invalid: true };
}

export function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right, "en"));
}

export function pushEffectDiagnostic(
  ctx: AnalysisContext,
  code: string,
  file: string,
  line: number,
  message: string,
  suggestion: string,
): void {
  const metadata = COMPILER_DIAGNOSTIC_CODES[code];
  ctx.diagnostics.push({
    severity: "error",
    code,
    ...(metadata ? { errorCode: metadata.code, docsUrl: metadata.docsUrl } : {}),
    file,
    line,
    message,
    suggestion,
  });
}

export function scanEffectRuntimeEscapes(sourceFile: SourceFile, ctx: AnalysisContext): void {
  const relativeFile = sourcePath(ctx.rootDir, sourceFile.fileName);
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relativeFile)) return;
  const namespaceBindings = new Set<string>();
  const runtimeBindings = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const moduleName = statement.moduleSpecifier.text;
    if (moduleName !== "effect" && moduleName !== "effect/Effect" && moduleName !== "effect/Runtime") continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) namespaceBindings.add(clause.name.text);
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      namespaceBindings.add(clause.namedBindings.name.text);
    } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        const imported = element.propertyName?.text ?? element.name.text;
        if (moduleName === "effect" && (imported === "Effect" || imported === "Runtime")) {
          namespaceBindings.add(element.name.text);
        }
        if (["runPromise", "runPromiseExit", "runSync", "runFork"].includes(imported)) {
          runtimeBindings.add(element.name.text);
        }
      }
    }
  }
  if (namespaceBindings.size === 0 && runtimeBindings.size === 0) return;
  for (const call of descendantsOfKind<CallExpression>(sourceFile, ts.isCallExpression)) {
    let runtimeName: string | undefined;
    if (ts.isPropertyAccessExpression(call.expression)
      && namespaceBindings.has(call.expression.expression.getText(sourceFile))
      && ["runPromise", "runPromiseExit", "runSync", "runFork"].includes(call.expression.name.text)) {
      runtimeName = call.expression.name.text;
    } else if (ts.isIdentifier(call.expression) && runtimeBindings.has(call.expression.text)) {
      runtimeName = call.expression.text;
    }
    if (!runtimeName) continue;
    pushEffectDiagnostic(
      ctx,
      "effect-direct-runtime-execution",
      sourcePath(ctx.rootDir, sourceFile.fileName),
      lineOf(call),
      `Direct ${runtimeName} execution escapes the Effect boundary.`,
      "Return the Effect program to the Elysia boundary; only the framework adapter may interpret it.",
    );
  }
}

export function isUnknownOrAny(type: ts.Type): boolean {
  return (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
}

export async function inferDefaultControllerScope(
  deps: readonly string[],
  skipSelfDeps: readonly string[],
  hasOnDestroyFlag: boolean,
  moduleProviders: readonly ProviderNode[],
  ctx: AnalysisContext,
): Promise<Scope> {
  if (hasOnDestroyFlag || skipSelfDeps.length > 0) return "request";
  const resolveLocalAlias = (token: string): string => {
    let current = token;
    const seen = new Set<string>();
    while (!seen.has(current)) {
      seen.add(current);
      const alias = moduleProviders.find(
        (candidate) => candidate.token === current && candidate.kind === "existing" && !candidate.multi && candidate.useExisting,
      );
      if (!alias?.useExisting) break;
      current = alias.useExisting;
    }
    return current;
  };

  for (const rawDep of deps) {
    const dep = resolveLocalAlias(rawDep);
    const tokenInfo = ctx.tokensByName.get(dep);
    const singleTokenMap = tokenInfo?.stringName ? { [dep]: tokenInfo.stringName } : undefined;
    if (isRequestContextToken(dep, singleTokenMap) || isJobContextToken(dep, singleTokenMap)) {
      return "request";
    }
    if (tokenInfo?.scope === "request" || tokenInfo?.scope === "job") {
      return "request";
    }
    const localMatches = moduleProviders.filter((candidate) => candidate.token === dep);
    if (localMatches.length > 0) {
      if (localMatches.some((candidate) => candidate.scope !== "application")) {
        return "request";
      }
      continue;
    }
    const classInfo = ctx.classesByName.get(dep);
    if (classInfo) {
      const depInjectable = await parseInjectableOptions(classInfo.decl, ctx);
      if (depInjectable?.scope === "request" || depInjectable?.scope === "job") {
        return "request";
      }
    }
  }
  return "application";
}

export async function parseController(
  input: Expression | ClassDeclaration,
  ctx: AnalysisContext,
  moduleProviders: readonly ProviderNode[] = [],
): Promise<ControllerNode | undefined> {
  let decl: ClassDeclaration | undefined;
  if (ts.isClassDeclaration(input)) {
    decl = input;
  } else {
    const unwrapped = unwrapForwardRef(input);
    const resolved = ts.isIdentifier(unwrapped) ? (await resolveDeclaration(unwrapped, ctx))[0] : undefined;
    if (resolved && ts.isClassDeclaration(resolved)) {
      decl = resolved;
    }
  }
  if (!decl) return undefined;
  const controllerDec = findDecorator(decl, "Controller");
  if (!controllerDec) return undefined;
  const controllerClassName = decl.name?.text ?? "<anonymous>";
  let path: string = "/";
  let standalone: boolean | undefined;
  let controllerFabric: ControllerFabricNode | undefined;
  let controllerAspects: AspectRefNode[] = [];
  let controllerSkipAspects: AspectSkipNode[] = [];
  let controllerSuppressDiagnostics: DiagnosticSuppressionNode[] = [];
  const pathArg = decoratorArguments(controllerDec)[0];
  if (pathArg) {
    if (ts.isStringLiteral(pathArg)) {
      path = pathArg.text;
    } else if (ts.isObjectLiteralExpression(pathArg)) {
      const p = stringLiteralProp(pathArg, "path");
      if (p) path = p;
      standalone = booleanProp(pathArg, "standalone");
      controllerFabric = await parseControllerFabric(
        getProp(pathArg, "fabric"),
        controllerClassName,
        decl.getSourceFile().fileName,
        ctx,
      );
      const rawCtrlAspects = await parseAspectRefs(
        getProp(pathArg, "aspects"),
        ctx,
        `controller ${controllerClassName}`,
      );
      controllerAspects = rawCtrlAspects.map((ref) => ({
        ...ref,
        binding: "explicit",
        declaredBy: "controller",
      }));
      controllerSkipAspects = parseSkipAspects(
        getProp(pathArg, "skipAspects"),
        ctx,
        `controller ${controllerClassName}`,
      );
      controllerSuppressDiagnostics = parseSuppressDiagnostics(
        getProp(pathArg, "suppressDiagnostics"),
        ctx,
        `controller ${controllerClassName}`,
      );
    }
  }
  const inheritedControllerAspects = await collectInheritedClassAspects(decl, ctx);

  const { deps, dependencyOptions, optionalDeps, selfDeps, skipSelfDeps, hostDeps, functionalInjects, missing } = await classDeps(decl, ctx);
  const file = sourcePath(ctx.rootDir, decl.getSourceFile().fileName);
  const controllerRebac = parseRequirePermissionDecorator(decl, file);
  if (missing) {
    warn(ctx, "missing-deps", `controller ${decl.name?.text} 的部分构造依赖无法静态解析`, file, lineOf(decl));
  }

  const injectable = (await parseInjectableOptions(decl, ctx));
  const routes: RouteNode[] = [];
  const schemaImports: Record<string, string> = {};
  const classGuards: string[] = [];
  for (const dec of decoratorsOf(decl)) {
    if (decoratorName(dec) === "UseGuards") {
      for (const gArg of decoratorArguments(dec)) {
        classGuards.push((await tokenText(gArg, ctx)));
      }
    }
  }

  for (const method of decl.members.filter(ts.isMethodDeclaration)) {
    for (const dec of decoratorsOf(method)) {
      const name = decoratorName(dec);
      const httpMethod = name ? ROUTE_DECORATORS[name] : undefined;
      if (!httpMethod) continue;
      const args = decoratorArguments(dec);
      const pathArg = args[0];
      const routePath = pathArg && ts.isStringLiteral(pathArg) ? pathArg.text : "/";
      const route: RouteNode = {
        method: httpMethod,
        path: routePath,
        handler: propertyName(method.name),
      };
      const routeRebac = parseRequirePermissionDecorator(method, file);
      if (routeRebac) {
        route.rebac = routeRebac;
        if (routeRebac.permission) {
          route.permission = routeRebac.permission;
        }
      }
      const signature = (await ctx.checker.getSignatureFromDeclaration(method));
      const returnType = (await signature?.getReturnType());
      const resultType = returnType && (await ctx.checker.typeToString(returnType));
      if (resultType && /\bResponse\b/.test(resultType)) route.nativeResponse = true;
      const pathParams: string[] = [];
      const paramRegex = /:([a-zA-Z0-9_]+)/g;
      let match: RegExpExecArray | null;
      const fullPath = joinRoutePaths(path, routePath);
      while ((match = paramRegex.exec(fullPath)) !== null) {
        if (match[1] !== undefined) pathParams.push(match[1]);
      }
      if (joinRoutePaths(path, routePath).endsWith("/*")) pathParams.push("*");
      if (pathParams.length > 0) route.pathParams = pathParams;

      const paramBindings: string[] = [];
      const queryBindings: string[] = [];
      const paramTransforms: Record<string, "number" | "boolean" | "string"> = {};
      const paramDefaults: Record<string, unknown> = {};
      const queryTransforms: Record<string, "number" | "boolean" | "string"> = {};
      const queryDefaults: Record<string, unknown> = {};
      let hasBodyBinding: boolean = false;
      const handlerParams: HandlerParamNode[] = [];
      for (const p of method.parameters) {
        const pName = parameterName(p);
        let hasBindingDecorator: boolean = false;
        let paramNode: HandlerParamNode | undefined;
        for (const pDec of decoratorsOf(p)) {
          const dName = decoratorName(pDec);
          const dArgs = decoratorArguments(pDec);
          if (dName === "Param") {
            hasBindingDecorator = true;
            const parsed = parseBindingOptions(dArgs, pName);
            paramBindings.push(parsed.name);
            if (parsed.transform) paramTransforms[parsed.name] = parsed.transform;
            if (parsed.default !== undefined) paramDefaults[parsed.name] = parsed.default;
            paramNode = {
              name: pName,
              kind: "param",
              bindingName: parsed.name,
              ...(parsed.transform ? { transform: parsed.transform } : {}),
              default: parsed.default,
            };
          } else if (dName === "Query") {
            hasBindingDecorator = true;
            if (dArgs.length === 0) {
              paramNode = { name: pName, kind: "query" };
            } else {
              const parsed = parseBindingOptions(dArgs, pName);
              queryBindings.push(parsed.name);
              if (parsed.transform) queryTransforms[parsed.name] = parsed.transform;
              if (parsed.default !== undefined) queryDefaults[parsed.name] = parsed.default;
              paramNode = {
                name: pName,
                kind: "query",
                bindingName: parsed.name,
                ...(parsed.transform ? { transform: parsed.transform } : {}),
                default: parsed.default,
              };
            }
          } else if (dName === "Body") {
            hasBindingDecorator = true;
            hasBodyBinding = true;
            paramNode = { name: pName, kind: "body" };
          } else if (dName === "Headers") {
            hasBindingDecorator = true;
            const argument = dArgs[0];
            const bindingName = argument !== undefined && ts.isStringLiteral(argument) ? argument.text : undefined;
            paramNode = { name: pName, kind: "headers", ...(bindingName === undefined ? {} : { bindingName }) };
          } else if (dName === "Cookie") {
            hasBindingDecorator = true;
            const argument = dArgs[0];
            const bindingName = argument !== undefined && ts.isStringLiteral(argument) ? argument.text : undefined;
            paramNode = { name: pName, kind: "cookie", ...(bindingName === undefined ? {} : { bindingName }) };
          }
        }
        // Automatic route parameter binding (Angular withComponentInputBinding pattern):
        // If a method parameter name matches a route path parameter (:name) and has no explicit binding decorator,
        // automatically infer the path parameter binding and deduce its primitive transform.
        if (!hasBindingDecorator && pathParams.includes(pName)) {
          paramBindings.push(pName);
          const typeText = p.type ? nodeText(p.type) : "";
          let inferredTransform: "number" | "boolean" | "string" | undefined;
          if (typeText === "number") {
            paramTransforms[pName] = "number";
            inferredTransform = "number";
          } else if (typeText === "boolean") {
            paramTransforms[pName] = "boolean";
            inferredTransform = "boolean";
          }
          paramNode = {
            name: pName,
            kind: "param",
            bindingName: pName,
            ...(inferredTransform ? { transform: inferredTransform } : {}),
          };
        } else if (!hasBindingDecorator) {
          if (pName === "req" || pName === "ctx" || pName === "context") {
            paramNode = { name: pName, kind: "context" };
          } else {
            paramNode = { name: pName, kind: "unknown" };
          }
        }
        if (paramNode) handlerParams.push(paramNode);
      }
      if (paramBindings.length > 0) route.paramBindings = paramBindings;
      if (queryBindings.length > 0) route.queryBindings = queryBindings;
      if (Object.keys(paramTransforms).length > 0) route.paramTransforms = paramTransforms;
      if (Object.keys(paramDefaults).length > 0) route.paramDefaults = paramDefaults;
      if (Object.keys(queryTransforms).length > 0) route.queryTransforms = queryTransforms;
      if (Object.keys(queryDefaults).length > 0) route.queryDefaults = queryDefaults;
      if (hasBodyBinding) route.hasBodyBinding = true;
      if (handlerParams.length > 0) route.handlerParams = handlerParams;

      const routeGuards: string[] = [...classGuards];
      const routeCanDeactivate: string[] = [];
      for (const mDec of decoratorsOf(method)) {
        const dName = decoratorName(mDec);
        const mArgs = decoratorArguments(mDec);
        if (dName === "UseGuards") {
          for (const gArg of mArgs) {
            routeGuards.push((await tokenText(gArg, ctx)));
          }
        } else if (dName === "CanDeactivate") {
          for (const gArg of mArgs) {
            routeCanDeactivate.push((await tokenText(gArg, ctx)));
          }
        } else if (dName === "Title") {
          const tArg = mArgs[0];
          if (tArg && ts.isStringLiteral(tArg)) {
            route.title = tArg.text;
          }
        } else if (dName === "Data") {
          const dArg = mArgs[0];
          if (dArg && ts.isObjectLiteralExpression(dArg)) {
            route.data = { ...route.data, ...parseObjectLiteralValues(dArg) };
          }
        } else if (dName === "Resolve") {
          const rArg = mArgs[0];
          if (rArg && ts.isObjectLiteralExpression(rArg)) {
            const resolvers: Record<string, string> = route.resolvers ?? {};
            for (const prop of rArg.properties) {
              if (ts.isPropertyAssignment(prop)) {
                const rName = propertyName(prop.name);
                const init = prop.initializer;
                if (init) resolvers[rName] = (await tokenText(init, ctx));
              }
            }
            if (Object.keys(resolvers).length > 0) {
              route.resolvers = resolvers;
            }
          }
        }
      }

      const optionsArg = args[1];
      const optionsObject = (await resolveStaticObjectLiteral(optionsArg, ctx));
      if (optionsObject) {
        const permission = stringLiteralProp(optionsObject, "permission");
        if (permission !== undefined) route.permission = permission;
        const auth = stringLiteralProp(optionsObject, "auth");
        if (auth === "public" || auth === "authenticated" || auth === "permission") route.auth = auth;
        const parsePolicy = (await routePolicyProperty(optionsObject, "parse", ctx));
        const deletePolicy = (await routePolicyProperty(optionsObject, "allowDeleteBody", ctx));
        const idempotency = checkedRouteIdempotency(optionsObject, ctx, route.handler);
        if (idempotency !== undefined) route.idempotency = idempotency;
        const tagsPolicy = (await routePolicyProperty(optionsObject, "tags", ctx));
        const invalidateTagsPolicy = (await routePolicyProperty(optionsObject, "invalidateTags", ctx));
        if (parsePolicy.unresolved || deletePolicy.unresolved || tagsPolicy.unresolved || invalidateTagsPolicy.unresolved) {
          ctx.diagnostics.push({ severity: "error", code: "unresolved-route-body-policy", file,
            message: `Route ${route.handler} body policy must be statically resolvable; dynamic spreads, computed keys and shorthand policies are unsupported.` });
        }
        const tags = checkedRouteTags(tagsPolicy.value, ctx, route.handler, "tags");
        if (tags !== undefined) route.tags = tags;
        const invalidateTags = checkedRouteTags(invalidateTagsPolicy.value, ctx, route.handler, "invalidateTags");
        if (invalidateTags !== undefined) route.invalidateTags = invalidateTags;
        const parse = parsePolicy.value;
        if (parse) {
          if (ts.isStringLiteral(parse) && parse.text === "none") route.parse = "none";
          else ctx.diagnostics.push({ severity: "error", code: "invalid-route-parser", file,
            message: `Route ${route.handler} parse must be the literal "none".` });
        }
        const allowDeleteBody = deletePolicy.value;
        if (allowDeleteBody) {
          if (allowDeleteBody.kind === ts.SyntaxKind.TrueKeyword) route.allowDeleteBody = true;
          else ctx.diagnostics.push({ severity: "error", code: "invalid-delete-body-opt-in", file,
            message: `Route ${route.handler} allowDeleteBody must be the literal true.` });
        }
        const isSseDecorator = name === "Sse";
        const isNdjsonDecorator = name === "Ndjson";
        const rawResponseExpr = getProp(optionsObject, "response");
        const responsesExpr = getProp(optionsObject, "responses");
        const rawSseExpr = getProp(optionsObject, "sse");
        const rawNdjsonExpr = getProp(optionsObject, "ndjson");
        const promoteSseShorthand =
          isSseDecorator
          && rawSseExpr === undefined
          && rawNdjsonExpr === undefined
          && rawResponseExpr !== undefined
          && responsesExpr === undefined;
        const promoteNdjsonShorthand =
          isNdjsonDecorator
          && rawNdjsonExpr === undefined
          && rawSseExpr === undefined
          && rawResponseExpr !== undefined
          && responsesExpr === undefined;
        const legacyResponseExpr = (promoteSseShorthand || promoteNdjsonShorthand) ? undefined : rawResponseExpr;
        const sseExpr = promoteSseShorthand ? rawResponseExpr : rawSseExpr;
        const ndjsonExpr = promoteNdjsonShorthand ? rawResponseExpr : rawNdjsonExpr;
        if (legacyResponseExpr !== undefined && responsesExpr !== undefined) {
          ctx.diagnostics.push({
            severity: "error",
            code: "conflicting-route-response-schema",
            errorCode: "SC3026",
            file,
            line: lineOf(optionsObject),
            message: `Route ${route.handler} declares both response and responses; choose the status-map responses field.`,
            suggestion: "Remove response and represent the successful response as responses: { 200: Schema }.",
          });
        }
        if (sseExpr !== undefined && ndjsonExpr !== undefined) {
          ctx.diagnostics.push({
            severity: "error",
            code: "conflicting-route-stream-schema",
            file,
            line: lineOf(optionsObject),
            message: `Route ${route.handler} declares both sse and ndjson; a streaming route must choose one wire framing protocol.`,
            suggestion: "Declare either sse (text/event-stream) or ndjson (application/x-ndjson), not both.",
          });
        } else if ((sseExpr !== undefined || ndjsonExpr !== undefined) && legacyResponseExpr !== undefined) {
          ctx.diagnostics.push({
            severity: "error",
            code: sseExpr !== undefined ? "conflicting-route-response-schema" : "conflicting-route-stream-schema",
            ...(sseExpr !== undefined ? { errorCode: "SC3026" } : {}),
            file,
            line: lineOf(optionsObject),
            message: `Route ${route.handler} declares ${sseExpr !== undefined ? "sse" : "ndjson"} alongside legacy response; use responses: { 401: ..., 404: ... } for pre-stream error status schemas instead.`,
            suggestion: "Remove response and optionally declare non-2xx pre-flight error contracts in responses.",
          });
        }
        const contract = getProp(optionsObject, "contract");
        if (contract && ts.isObjectLiteralExpression(contract)) {
          route.contract = {};
          for (const field of ["body", "response", "evidence"] as const) {
            const value = stringLiteralProp(contract, field);
            const allowed = field === "body" ? ["framework", "domain"]
              : field === "response" ? ["framework", "trusted-json", "native-json", "binary", "stream"] : undefined;
            if (getProp(contract, field) && (!value || (allowed && !allowed.includes(value)))) {
              ctx.diagnostics.push({ severity: "error", code: "invalid-route-contract", file,
                message: `Invalid contract.${field} on ${route.handler}; use an explicit supported string literal.` });
            } else if (value) Object.assign(route.contract, { [field]: value });
          }
        }
        const effectExpr = getProp(optionsObject, "effect");
        if (effectExpr) {
          if (effectExpr.kind === ts.SyntaxKind.FalseKeyword) {
            route.effectMode = "simple";
          } else {
          const effectObject = (await resolveStaticObjectLiteral(effectExpr, ctx));
          if (!effectObject) {
            ctx.diagnostics.push({
              severity: "error",
              code: "invalid-effect-contract",
              errorCode: "SC3030",
              docsUrl: "https://supacloud.dev/errors/SC3030",
              file,
              line: lineOf(effectExpr),
              message: `Route ${route.handler} effect must be a statically resolvable object literal.`,
              suggestion: 'Use effect: { required: true, errors: [...], dependencies: [...], retry: "none" }.',
            });
          } else {
            const effect: EffectRouteNode = { required: true };
            const requiredExpr = getProp(effectObject, "required");
            if (requiredExpr !== undefined && booleanProp(effectObject, "required") !== true) {
              ctx.diagnostics.push({
                severity: "error",
                code: "invalid-effect-contract",
                errorCode: "SC3030",
                docsUrl: "https://supacloud.dev/errors/SC3030",
                file,
                line: lineOf(requiredExpr),
                message: `Route ${route.handler} effect.required must be the literal true.`,
              });
            }
            const retry = stringLiteralProp(effectObject, "retry");
            if (retry !== undefined) {
              if (retry !== "none" && retry !== "explicit") {
                ctx.diagnostics.push({
                  severity: "error",
                  code: "invalid-effect-retry",
                  errorCode: "SC3031",
                  docsUrl: "https://supacloud.dev/errors/SC3031",
                  file,
                  line: lineOf(getProp(effectObject, "retry")!),
                  message: `Route ${route.handler} effect.retry must be "none" or "explicit".`,
                });
              } else {
                effect.retry = retry;
              }
            } else if (ctx.effectOptions.requireRetryPolicy === false) {
              effect.retry = "none";
            }
            const maxAttemptsExpr = getProp(effectObject, "maxAttempts");
            if (maxAttemptsExpr !== undefined) {
              const maxAttempts = numberLiteralProp(effectObject, "maxAttempts");
              if (maxAttempts === undefined || maxAttempts < 1 || !Number.isInteger(maxAttempts)) {
                ctx.diagnostics.push({
                  severity: "error",
                  code: "invalid-effect-retry",
                  errorCode: "SC3031",
                  docsUrl: "https://supacloud.dev/errors/SC3031",
                  file,
                  line: lineOf(maxAttemptsExpr),
                  message: `Route ${route.handler} effect.maxAttempts must be a positive integer.`,
                });
              } else {
                effect.maxAttempts = maxAttempts;
              }
            }
            if (effect.retry === "explicit" && effect.maxAttempts === undefined) {
              ctx.diagnostics.push({
                severity: "error",
                code: "invalid-effect-retry",
                errorCode: "SC3031",
                docsUrl: "https://supacloud.dev/errors/SC3031",
                file,
                line: lineOf(effectExpr),
                message: `Route ${route.handler} effect.maxAttempts is required when retry is "explicit".`,
              });
            }
            const timeoutExpr = getProp(effectObject, "timeoutMs");
            if (timeoutExpr !== undefined) {
              const timeoutMs = numberLiteralProp(effectObject, "timeoutMs");
              if (timeoutMs === undefined || timeoutMs <= 0 || !Number.isInteger(timeoutMs)) {
                ctx.diagnostics.push({
                  severity: "error",
                  code: "invalid-effect-timeout",
                  errorCode: "SC3032",
                  docsUrl: "https://supacloud.dev/errors/SC3032",
                  file,
                  line: lineOf(timeoutExpr),
                  message: `Route ${route.handler} effect.timeoutMs must be a positive integer.`,
                });
              } else {
                effect.timeoutMs = timeoutMs;
              }
            }
            const dependenciesExpr = getProp(effectObject, "dependencies");
            if (dependenciesExpr !== undefined) {
              const dependenciesArray = (await resolveStaticArrayLiteral(dependenciesExpr, ctx));
              if (!dependenciesArray
                || dependenciesArray.elements.some((element) => !ts.isStringLiteral(element) || element.text.trim().length === 0)) {
                ctx.diagnostics.push({
                  severity: "error",
                  code: "invalid-effect-dependencies",
                  errorCode: "SC3033",
                  docsUrl: "https://supacloud.dev/errors/SC3033",
                  file,
                  line: lineOf(dependenciesExpr),
                  message: `Route ${route.handler} effect.dependencies must be a string array or a const initialized with one.`,
                });
              } else {
                effect.dependencies = dependenciesArray.elements.map((element) => (element as ts.StringLiteral).text);
                if (new Set(effect.dependencies).size !== effect.dependencies.length) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "invalid-effect-dependencies",
                    errorCode: "SC3033",
                    docsUrl: "https://supacloud.dev/errors/SC3033",
                    file,
                    line: lineOf(dependenciesExpr),
                    message: `Route ${route.handler} effect.dependencies must not contain duplicate service names.`,
                    suggestion: "List each logical Effect dependency exactly once.",
                  });
                }
              }
            }
            const errorsExpr = getProp(effectObject, "errors");
            if (errorsExpr !== undefined) {
              const resolvedErrors = await resolveEffectErrorsExpression(errorsExpr, route.handler, file, ctx);
              if (resolvedErrors !== undefined) {
                effect.errors = resolvedErrors;
              }
            }
            route.effect = effect;
            const effectArguments = (await effectTypeArgumentsOf(returnType, ctx));
            const promiseReturn = Boolean(resultType && /\bPromise(?:<|\s)/.test(resultType));
            if (promiseReturn) {
              pushEffectDiagnostic(
                ctx,
                "effect-promise-return",
                file,
                lineOf(method),
                `Route ${route.handler} returns Promise instead of an Effect program.`,
                "Return Effect.Effect<Success, Failure, Requirements>; the Elysia boundary owns Promise interpretation.",
              );
            } else if (!effectArguments) {
              ctx.diagnostics.push({
                severity: "error",
                code: "effect-return-type",
                errorCode: "SC3035",
                docsUrl: "https://supacloud.dev/errors/SC3035",
                file,
                line: lineOf(method),
                message: `Route ${route.handler} declares an Effect contract but returns ${resultType ?? "an unresolved type"}.`,
                suggestion: "Return Effect.Effect<Success, Failure, Requirements> from the handler.",
              });
            }
            if (effectArguments) {
              const [, failureType, environmentType] = effectArguments;
              const failure = (await effectFailureTags(failureType, method, ctx));
              if (ctx.effectOptions.requireTaggedErrorTypes && failure.invalid) {
                pushEffectDiagnostic(
                  ctx,
                  "effect-error-type",
                  file,
                  lineOf(method),
                  `Route ${route.handler} must use never or a tagged failure union in Effect's error channel, not ${(await effectTypeName(failureType, method, ctx))}.`,
                  "Replace unknown/any with never or a union of objects carrying a literal _tag.",
                );
              } else if (ctx.effectOptions.requireTaggedErrorTypes && effect.errors !== undefined && !failure.invalid) {
                const declaredTags = sortedUnique(effect.errors.map((entry) => entry.tag));
                const typedTags = sortedUnique(failure.tags);
                if (declaredTags.join("\u0000") !== typedTags.join("\u0000")) {
                  pushEffectDiagnostic(
                    ctx,
                    "effect-error-mapping-type",
                    file,
                    lineOf(method),
                    `Route ${route.handler} maps [${declaredTags.join(", ")}], but its Effect failure type declares [${typedTags.join(", ")}].`,
                    "Make effect.errors and the Effect error type the same tagged union; do not hide unmapped failures.",
                  );
                }
              }

              const environment = (await effectEnvironmentNames(environmentType, method, ctx));
              if (ctx.effectOptions.requireExactDependencyTypes && effect.dependencies !== undefined) {
                if (environment.invalid) {
                  pushEffectDiagnostic(
                    ctx,
                    "effect-dependency-mismatch",
                    file,
                    lineOf(method),
                    `Route ${route.handler} uses an Effect environment that cannot be represented by its explicit dependency list.`,
                    "Use named service types or never in the third Effect type parameter.",
                  );
                } else {
                  const declaredDependencies = sortedUnique(effect.dependencies);
                  const typedDependencies = sortedUnique(environment.names);
                  if (declaredDependencies.join("\u0000") !== typedDependencies.join("\u0000")) {
                    pushEffectDiagnostic(
                      ctx,
                      "effect-dependency-mismatch",
                      file,
                      lineOf(method),
                      `Route ${route.handler} declares dependencies [${declaredDependencies.join(", ")}], but its Effect environment is [${typedDependencies.join(", ")}].`,
                      "Make effect.dependencies exactly match the third Effect type parameter.",
                    );
                  }
                }
              }
              if (ctx.effectOptions.requireTimeoutForDependencies
                && (effect.dependencies?.length ?? 0) > 0
                && effect.timeoutMs === undefined) {
                pushEffectDiagnostic(
                  ctx,
                  "effect-timeout-required",
                  file,
                  lineOf(method),
                  `Route ${route.handler} declares external Effect dependencies without a timeout.`,
                  "Add a positive effect.timeoutMs so external I/O cannot occupy a request indefinitely.",
                );
              }
            }
            if (ctx.effectOptions.forbidDirectThrows && method.body) {
              for (const throwStatement of descendantsOfKind(method.body, ts.isThrowStatement)) {
                pushEffectDiagnostic(
                  ctx,
                  "effect-direct-throw",
                  file,
                  lineOf(throwStatement),
                  `Route ${route.handler} throws directly instead of representing failure in Effect.`,
                  "Use Effect.fail with a tagged error value and map it in effect.errors.",
                );
              }
            }
          }
          }
        }
        for (const field of ["body", "params", "query", "headers", "cookie", "response"] as const) {
          const schemaExpr = field === "response" ? legacyResponseExpr : getProp(optionsObject, field);
          if (schemaExpr && ts.isIdentifier(schemaExpr)) {
            route[field] = nodeText(schemaExpr);
            const importPath = (await importPathOf(schemaExpr, ctx));
            if (importPath) schemaImports[schemaExpr.text] = importPath;
            const declaration = (await resolveDeclaration(schemaExpr, ctx))[0];
            const opaque = (await isOpaqueSchema(schemaExpr, declaration, ctx));
            (route.schemaKinds ??= {})[field] = opaque ? "opaque" : "declared";
            if (opaque) {
              ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, schemaExpr.text), "opaque");
            } else {
              await recordStaticRouteSchema(importPath, schemaExpr.text, declaration, ctx);
            }
          }
        }
        const responsesObject = (await resolveStaticObjectLiteral(responsesExpr, ctx));
        if (responsesObject) {
          const responses: Record<string, string> = {};
          const selectors = new Map<string, string>();
          for (const property of responsesObject.properties) {
            if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) continue;
            const status = propertyName(property.name);
            if (!isRouteResponseSelector(status)) {
              ctx.diagnostics.push({
                severity: "error",
                code: "invalid-route-response-selector",
                errorCode: "SC3025",
                docsUrl: "https://supacloud.dev/errors/SC3025",
                file,
                line: lineOf(property.name),
                message: `Route ${route.handler} uses unsupported response selector "${status}". Use an HTTP status (100-599), a status family such as 4XX/5XX, or default.`,
              });
              continue;
            }
            const canonical = canonicalRouteResponseSelector(status);
            const existingSelector = selectors.get(canonical);
            if (existingSelector !== undefined) {
              ctx.diagnostics.push({
                severity: "error",
                code: "duplicate-route-response-selector",
                errorCode: "SC3027",
                docsUrl: "https://supacloud.dev/errors/SC3027",
                file,
                line: lineOf(property.name),
                message: `Route ${route.handler} declares duplicate response selectors "${existingSelector}" and "${status}".`,
                suggestion: `Keep one ${canonical} selector so runtime, clients and OpenAPI choose the same schema.`,
              });
              continue;
            }
            selectors.set(canonical, status);
            const schemaExpr = property.initializer;
            if (!ts.isIdentifier(schemaExpr)) {
              ctx.diagnostics.push({
                severity: "error",
                code: "invalid-route-response-map",
                file,
                message: `Route ${route.handler} response schemas must be exported identifier references.`,
              });
              continue;
            }
            responses[canonical] = schemaExpr.text;
            const importPath = (await importPathOf(schemaExpr, ctx));
            if (importPath) schemaImports[schemaExpr.text] = importPath;
            const declaration = (await resolveDeclaration(schemaExpr, ctx))[0];
            const opaque = (await isOpaqueSchema(schemaExpr, declaration, ctx));
            const previousKind = route.schemaKinds?.response;
            (route.schemaKinds ??= {}).response = opaque || previousKind === "opaque" ? "opaque" : "declared";
            if (opaque) {
              ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, schemaExpr.text), "opaque");
            } else {
              await recordStaticRouteSchema(importPath, schemaExpr.text, declaration, ctx);
            }
          }
          if (Object.keys(responses).length > 0) {
            if (
              (sseExpr !== undefined || ndjsonExpr !== undefined)
              && Object.keys(responses).some((sel) => sel === "200" || sel === "2XX")
            ) {
              ctx.diagnostics.push({
                severity: "error",
                code: "conflicting-route-stream-schema",
                file,
                line: lineOf(responsesObject),
                message: `Route ${route.handler} declares 200/2XX in responses alongside ${sseExpr !== undefined ? "sse" : "ndjson"}; HTTP 200 belongs to the stream framing contract.`,
                suggestion: "Keep only non-2xx pre-stream error status selectors (e.g. 400, 401, 403, 404) in responses on streaming routes.",
              });
            }
            route.responses = responses;
          }
        }
        if (ndjsonExpr !== undefined) {
          if (!ts.isIdentifier(ndjsonExpr)) {
            ctx.diagnostics.push({
              severity: "error",
              code: "conflicting-route-stream-schema",
              file,
              line: lineOf(ndjsonExpr),
              message: `Route ${route.handler} ndjson schema must be an exported identifier reference.`,
              suggestion: "Extract the NDJSON chunk schema as a named const export and reference it by identifier.",
            });
          } else {
            route.ndjson = ndjsonExpr.text;
            const importPath = await importPathOf(ndjsonExpr, ctx);
            if (importPath) schemaImports[ndjsonExpr.text] = importPath;
            const declaration = (await resolveDeclaration(ndjsonExpr, ctx))[0];
            const opaque = await isOpaqueSchema(ndjsonExpr, declaration, ctx);
            (route.schemaKinds ??= {}).ndjson = opaque ? "opaque" : "declared";
            if (opaque) {
              ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, ndjsonExpr.text), "opaque");
            } else {
              await recordStaticRouteSchema(importPath, ndjsonExpr.text, declaration, ctx);
            }
          }
        }
        if (sseExpr !== undefined) {
          if (ts.isIdentifier(sseExpr)) {
            const sseMapCandidate = await resolveStaticObjectLiteral(sseExpr, ctx);
            const sseDecl = (await resolveDeclaration(sseExpr, ctx))[0];
            const isTypeBoxCallDecl =
              sseDecl !== undefined
              && ts.isVariableDeclaration(sseDecl)
              && sseDecl.initializer !== undefined
              && ts.isCallExpression(unwrapStaticExpression(sseDecl.initializer));
            if (!sseMapCandidate || isTypeBoxCallDecl) {
              route.sse = sseExpr.text;
              const importPath = await importPathOf(sseExpr, ctx);
              if (importPath) schemaImports[sseExpr.text] = importPath;
              const opaque = await isOpaqueSchema(sseExpr, sseDecl, ctx);
              (route.schemaKinds ??= {}).sse = opaque ? "opaque" : "declared";
              if (opaque) {
                ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, sseExpr.text), "opaque");
              } else {
                await recordStaticRouteSchema(importPath, sseExpr.text, sseDecl, ctx);
              }
            } else {
              const sseMap: Record<string, string> = {};
              for (const prop of sseMapCandidate.properties) {
                if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "conflicting-route-stream-schema",
                    file,
                    line: lineOf(prop),
                    message: `Route ${route.handler} sse event map cannot use dynamic spreads or methods.`,
                    suggestion: "Declare each SSE event explicitly as { delta: DeltaSchema, done: DoneSchema }.",
                  });
                  continue;
                }
                if (ts.isComputedPropertyName(prop.name)) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "conflicting-route-stream-schema",
                    file,
                    line: lineOf(prop.name),
                    message: `Route ${route.handler} sse event names must be static identifiers or string literals.`,
                  });
                  continue;
                }
                const eventName = propertyName(prop.name).trim();
                if (!eventName || eventName === "__error" || /[\r\n:]/.test(eventName)) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "conflicting-route-stream-schema",
                    file,
                    line: lineOf(prop.name),
                    message: `Route ${route.handler} uses invalid or reserved SSE event name ${JSON.stringify(eventName)}.`,
                    suggestion: "Use non-empty event names without colons/newlines; '__error' is reserved for framework stream error frames.",
                  });
                  continue;
                }
                const valExpr = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
                if (!ts.isIdentifier(valExpr)) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "conflicting-route-stream-schema",
                    file,
                    line: lineOf(valExpr),
                    message: `Route ${route.handler} sse event '${eventName}' schema must be an exported identifier reference.`,
                  });
                  continue;
                }
                sseMap[eventName] = valExpr.text;
                const importPath = await importPathOf(valExpr, ctx);
                if (importPath) schemaImports[valExpr.text] = importPath;
                const declaration = (await resolveDeclaration(valExpr, ctx))[0];
                const opaque = await isOpaqueSchema(valExpr, declaration, ctx);
                const prev = route.schemaKinds?.sse;
                (route.schemaKinds ??= {}).sse = opaque || prev === "opaque" ? "opaque" : "declared";
                if (opaque) {
                  ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, valExpr.text), "opaque");
                } else {
                  await recordStaticRouteSchema(importPath, valExpr.text, declaration, ctx);
                }
              }
              if (Object.keys(sseMap).length > 0) route.sse = sseMap;
            }
          } else {
            const sseObject = await resolveStaticObjectLiteral(sseExpr, ctx);
            if (!sseObject) {
              ctx.diagnostics.push({
                severity: "error",
                code: "conflicting-route-stream-schema",
                file,
                line: lineOf(sseExpr),
                message: `Route ${route.handler} sse must be a schema identifier or a static { eventName: Schema } object literal.`,
                suggestion: "Use sse: ChunkSchema or sse: { delta: DeltaSchema, done: DoneSchema }.",
              });
            } else {
              const sseMap: Record<string, string> = {};
              for (const prop of sseObject.properties) {
                if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "conflicting-route-stream-schema",
                    file,
                    line: lineOf(prop),
                    message: `Route ${route.handler} sse event map cannot use dynamic spreads or methods.`,
                    suggestion: "Declare each SSE event explicitly as { delta: DeltaSchema, done: DoneSchema }.",
                  });
                  continue;
                }
                if (ts.isComputedPropertyName(prop.name)) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "conflicting-route-stream-schema",
                    file,
                    line: lineOf(prop.name),
                    message: `Route ${route.handler} sse event names must be static identifiers or string literals.`,
                  });
                  continue;
                }
                const eventName = propertyName(prop.name).trim();
                if (!eventName || eventName === "__error" || /[\r\n:]/.test(eventName)) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "conflicting-route-stream-schema",
                    file,
                    line: lineOf(prop.name),
                    message: `Route ${route.handler} uses invalid or reserved SSE event name ${JSON.stringify(eventName)}.`,
                    suggestion: "Use non-empty event names without colons/newlines; '__error' is reserved for framework stream error frames.",
                  });
                  continue;
                }
                const valExpr = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
                if (!ts.isIdentifier(valExpr)) {
                  ctx.diagnostics.push({
                    severity: "error",
                    code: "conflicting-route-stream-schema",
                    file,
                    line: lineOf(valExpr),
                    message: `Route ${route.handler} sse event '${eventName}' schema must be an exported identifier reference.`,
                  });
                  continue;
                }
                sseMap[eventName] = valExpr.text;
                const importPath = await importPathOf(valExpr, ctx);
                if (importPath) schemaImports[valExpr.text] = importPath;
                const declaration = (await resolveDeclaration(valExpr, ctx))[0];
                const opaque = await isOpaqueSchema(valExpr, declaration, ctx);
                const prev = route.schemaKinds?.sse;
                (route.schemaKinds ??= {}).sse = opaque || prev === "opaque" ? "opaque" : "declared";
                if (opaque) {
                  ctx.routeSchemaSkips.set(routeSchemaGraphKey(importPath, valExpr.text), "opaque");
                } else {
                  await recordStaticRouteSchema(importPath, valExpr.text, declaration, ctx);
                }
              }
              if (Object.keys(sseMap).length > 0) route.sse = sseMap;
            }
          }
        }
        const commandExpr = getProp(optionsObject, "command");
        if (commandExpr && ts.isIdentifier(commandExpr)) {
          const commandDecl = (await resolveDeclaration(commandExpr, ctx))[0];
          route.command = commandDecl && ts.isClassDeclaration(commandDecl)
            ? (commandDecl.name?.text ?? commandExpr.text)
            : commandExpr.text;
        }
        const guardsExpr = getProp(optionsObject, "guards");
        if (guardsExpr && ts.isArrayLiteralExpression(guardsExpr)) {
          for (const el of guardsExpr.elements) {
            routeGuards.push((await tokenText(el, ctx)));
          }
        }
        const canMatchExpr = getProp(optionsObject, "canMatch");
        if (canMatchExpr && ts.isArrayLiteralExpression(canMatchExpr)) {
          const canMatchList: string[] = [];
          for (const el of canMatchExpr.elements) {
            canMatchList.push((await tokenText(el, ctx)));
          }
          if (canMatchList.length > 0) {
            route.canMatch = canMatchList;
          }
        }
        const canDeactivateExpr = getProp(optionsObject, "canDeactivate");
        if (canDeactivateExpr && ts.isArrayLiteralExpression(canDeactivateExpr)) {
          for (const el of canDeactivateExpr.elements) {
            routeCanDeactivate.push((await tokenText(el, ctx)));
          }
        }
        const resolversExpr = getProp(optionsObject, "resolvers");
        if (resolversExpr && ts.isObjectLiteralExpression(resolversExpr)) {
          const resolvers: Record<string, string> = {};
          for (const prop of resolversExpr.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const rName = propertyName(prop.name);
              const init = prop.initializer;
              if (init) resolvers[rName] = (await tokenText(init, ctx));
            }
          }
          if (Object.keys(resolvers).length > 0) {
            route.resolvers = resolvers;
          }
        }
        const redirectToExpr = getProp(optionsObject, "redirectTo");
        if (redirectToExpr && ts.isStringLiteral(redirectToExpr)) {
          route.redirectTo = redirectToExpr.text;
        }
        const pathMatchExpr = getProp(optionsObject, "pathMatch");
        if (pathMatchExpr && ts.isStringLiteral(pathMatchExpr)) {
          const val = pathMatchExpr.text;
          if (val === "full" || val === "prefix") {
            route.pathMatch = val;
          }
        }
        const titleExpr = getProp(optionsObject, "title");
        if (titleExpr && ts.isStringLiteral(titleExpr)) {
          route.title = titleExpr.text;
        }
        const dataExpr = getProp(optionsObject, "data");
        if (dataExpr && ts.isObjectLiteralExpression(dataExpr)) {
          route.data = { ...route.data, ...parseObjectLiteralValues(dataExpr) };
        }
        const aspects = (await parseAspectRefs(
          getProp(optionsObject, "aspects"),
          ctx,
          `route ${httpMethod} ${routePath}`,
        ));
        if (aspects.length > 0) route.aspects = aspects;
        const inlineContracts = await parseInlineContracts(
          getProp(optionsObject, "contracts"),
          ctx,
          `route ${httpMethod} ${routePath}`,
        );
        if (inlineContracts.length > 0) route.contracts = inlineContracts;
        const skipAspects = parseSkipAspects(
          getProp(optionsObject, "skipAspects"),
          ctx,
          `route ${httpMethod} ${routePath}`,
        );
        if (skipAspects.length > 0) route.skipAspects = skipAspects;
        const suppressDiagnostics = parseSuppressDiagnostics(
          getProp(optionsObject, "suppressDiagnostics"),
          ctx,
          `route ${httpMethod} ${routePath}`,
        );
        if (suppressDiagnostics.length > 0) route.suppressDiagnostics = suppressDiagnostics;
      }
      if (routeGuards.length > 0) {
        route.guards = routeGuards;
      }
      if (routeCanDeactivate.length > 0) {
        route.canDeactivate = routeCanDeactivate;
      }
      const isStreamingRoute = route.sse !== undefined || route.ndjson !== undefined;
      const hasOutputContract =
        isStreamingRoute
        || route.response !== undefined
        || (route.responses !== undefined && Object.keys(route.responses).length > 0);
      if (returnType !== undefined && hasOutputContract && (!route.nativeResponse || isStreamingRoute)) {
        const streamMode: RouteStreamProvenanceMode =
          route.ndjson !== undefined
            ? "ndjson"
            : route.sse !== undefined && typeof route.sse === "object"
              ? "sse-map"
              : typeof route.sse === "string"
                ? "sse-single"
                : "unary";
        const provenance = await extractRouteReturnProvenance(
          returnType,
          method,
          streamMode,
          ctx,
        );
        if (provenance !== undefined) {
          const controllerIdentity = {
            file,
            className: decl.name?.text ?? "<anonymous>",
            path,
          };
          ctx.routeReturnProvenance.set(
            routeReturnProvenanceKey(controllerIdentity, route),
            provenance,
          );
        }
      }
      if (inheritedControllerAspects.length > 0 || controllerAspects.length > 0) {
        route.aspects = [
          ...inheritedControllerAspects.map((ref) => ({ ...ref })),
          ...controllerAspects.map((ref) => ({ ...ref })),
          ...(route.aspects ?? []),
        ];
      }
      if (controllerSkipAspects.length > 0) {
        const routeSkipByName = new Map<string, AspectSkipNode>();
        for (const skip of controllerSkipAspects) routeSkipByName.set(skip.name, { ...skip });
        for (const skip of route.skipAspects ?? []) routeSkipByName.set(skip.name, skip);
        route.skipAspects = [...routeSkipByName.values()];
      }
      routes.push(route);
    }
  }

  const hasOnDestroyFlag = hasDestroyHook(decl);
  const effectiveScope: Scope = injectable?.scope
    ?? await inferDefaultControllerScope(deps, skipSelfDeps, hasOnDestroyFlag, moduleProviders, ctx);
  const controllerHeritage = await extractClassHeritageContract(decl, ctx);

  return {
    className: controllerClassName,
    path,
    scope: effectiveScope,
    deps,
    ...(hasOnDestroyFlag ? { hasOnDestroy: true } : {}),
    ...(hasInitHook(decl) ? { hasOnInit: true } : {}),
    ...(dependencyOptions.length > 0 ? { dependencyOptions } : {}),
    ...(optionalDeps.length > 0 ? { optionalDeps } : {}),
    ...(selfDeps.length > 0 ? { selfDeps } : {}),
    ...(skipSelfDeps.length > 0 ? { skipSelfDeps } : {}),
    ...(hostDeps.length > 0 ? { hostDeps } : {}),
    ...(functionalInjects.length > 0 ? { functionalInjects } : {}),
    ...(standalone ? { standalone: true } : {}),
    ...(controllerFabric ? { fabric: controllerFabric } : {}),
    ...(controllerAspects.length > 0 ? { aspects: controllerAspects } : {}),
    ...(controllerSkipAspects.length > 0 ? { skipAspects: controllerSkipAspects } : {}),
    ...(controllerSuppressDiagnostics.length > 0 ? { suppressDiagnostics: controllerSuppressDiagnostics } : {}),
    ...(controllerRebac ? { rebac: controllerRebac } : {}),
    ...controllerHeritage,
    routes,
    file,
    importPath: modulePath(ctx.rootDir, decl.getSourceFile().fileName),
    ...(Object.keys(schemaImports).length > 0 ? { schemaImports } : {}),
  };
}
