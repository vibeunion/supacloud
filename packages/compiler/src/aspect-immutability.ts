import * as ts from "@supacloud/db/typescript";
import type { SourceTextFile } from "./architecture-governance";
import type {
  ApplicationGraph,
  AspectPolicyConfig,
  DefaultAspectsConfig,
  Diagnostic,
  FabricConfig,
} from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

const ASPECT_BUILDER_FUNCTIONS = new Set([
  "defineStaticAspect",
  "defineStaticAspectFactory",
  "defineBoundaryAdvice",
  "defineInjectableAspect",
  "defineInjectableAspectFactory",
]);

const FABRIC_BUILDER_FUNCTIONS = new Set([
  "defineModuleFabric",
  "defineControllerFabric",
  "defineTransitiveModuleFabric",
]);

const TS_QUALIFIED_AST_HANDLE_NAMES = new Set([
  "Program",
  "SourceFile",
  "TypeChecker",
  "LanguageService",
  "CompilerHost",
  "Node",
  "Symbol",
  "Type",
  "Declaration",
  "ClassDeclaration",
  "MethodDeclaration",
  "InterfaceDeclaration",
  "CallExpression",
  "ObjectLiteralExpression",
  "Decorator",
]);

const UNQUALIFIED_COMPILER_AST_HANDLE_NAMES = new Set([
  "Program",
  "SourceFile",
  "TypeChecker",
  "LanguageService",
  "CompilerHost",
]);

function detectCompilerAstHandleType(typeNode: ts.TypeNode | undefined, sf: ts.SourceFile): string | undefined {
  if (!typeNode) return undefined;
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = typeNode.typeName;
    if (ts.isQualifiedName(name)) {
      const left = name.left.getText(sf);
      const right = name.right.text;
      if ((left === "ts" || left.endsWith(".ts")) && TS_QUALIFIED_AST_HANDLE_NAMES.has(right)) {
        return `${left}.${right}`;
      }
    } else if (ts.isIdentifier(name) && UNQUALIFIED_COMPILER_AST_HANDLE_NAMES.has(name.text)) {
      return name.text;
    }
    if (typeNode.typeArguments) {
      for (const arg of typeNode.typeArguments) {
        const hit = detectCompilerAstHandleType(arg, sf);
        if (hit) return hit;
      }
    }
    return undefined;
  }
  if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
    for (const member of typeNode.types) {
      const hit = detectCompilerAstHandleType(member, sf);
      if (hit) return hit;
    }
    return undefined;
  }
  if (ts.isArrayTypeNode(typeNode)) {
    return detectCompilerAstHandleType(typeNode.elementType, sf);
  }
  if (ts.isTypeOperatorNode(typeNode) || ts.isParenthesizedTypeNode(typeNode)) {
    return detectCompilerAstHandleType(typeNode.type, sf);
  }
  return undefined;
}

const MUTATING_COLLECTION_METHODS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
  "set",
  "add",
  "delete",
  "clear",
]);

const ASSIGNMENT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

const GLOBAL_MUTABLE_ROOTS = new Set(["globalThis", "global", "window", "self"]);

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

interface ParsedStatefulOptIn {
  readonly present: boolean;
  readonly validReason?: string;
  readonly node?: ts.Node;
}

function parseStatefulFromMeta(metaArg: ts.Expression | undefined): ParsedStatefulOptIn {
  if (!metaArg) return { present: false };
  const unwrapped = unwrapExpr(metaArg);
  if (!ts.isObjectLiteralExpression(unwrapped)) return { present: false };
  const statefulProp = getObjProp(unwrapped, "stateful");
  if (!statefulProp) return { present: false };
  if (!ts.isObjectLiteralExpression(statefulProp)) {
    return { present: true, node: statefulProp };
  }
  const reasonExpr = getObjProp(statefulProp, "reason");
  if (reasonExpr && (ts.isStringLiteral(reasonExpr) || ts.isNoSubstitutionTemplateLiteral(reasonExpr))) {
    const trimmed = reasonExpr.text.trim();
    if (trimmed.length > 0) {
      return { present: true, validReason: trimmed, node: statefulProp };
    }
  }
  return { present: true, node: reasonExpr ?? statefulProp };
}

function collectBindingIdentifiers(name: ts.BindingName, target: Set<string>): void {
  if (ts.isIdentifier(name)) {
    target.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el) && el.name) {
      collectBindingIdentifiers(el.name, target);
    }
  }
}

/** Collects all lexical identifier names declared inside `rootFn` (including its own parameters). */
function collectLocalDeclarationsInScope(rootFn: ts.FunctionLikeDeclaration): Set<string> {
  const locals = new Set<string>();
  if (
    (ts.isFunctionDeclaration(rootFn) || ts.isFunctionExpression(rootFn) || ts.isMethodDeclaration(rootFn))
    && rootFn.name
    && ts.isIdentifier(rootFn.name)
  ) {
    locals.add(rootFn.name.text);
  }
  for (const param of rootFn.parameters) {
    collectBindingIdentifiers(param.name, locals);
  }

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) {
      collectBindingIdentifiers(node.name, locals);
    } else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
      if (node.name && ts.isIdentifier(node.name)) {
        locals.add(node.name.text);
      }
    } else if (ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
      if (node !== rootFn) {
        if (!ts.isArrowFunction(node) && node.name && ts.isIdentifier(node.name)) {
          locals.add(node.name.text);
        }
        for (const p of node.parameters) {
          collectBindingIdentifiers(p.name, locals);
        }
      }
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      collectBindingIdentifiers(node.variableDeclaration.name, locals);
    }
    ts.forEachChild(node, visit);
  };

  if (rootFn.body) {
    visit(rootFn.body);
  }
  return locals;
}

function extractRootIdentifier(rawExpr: ts.Expression): { readonly root: string; readonly pathText: string } | undefined {
  let current = unwrapExpr(rawExpr);
  const parts: string[] = [];
  while (true) {
    if (ts.isPropertyAccessExpression(current)) {
      parts.unshift(current.name.text);
      current = unwrapExpr(current.expression);
      continue;
    }
    if (ts.isElementAccessExpression(current)) {
      parts.unshift("[...]");
      current = unwrapExpr(current.expression);
      continue;
    }
    break;
  }
  if (ts.isIdentifier(current)) {
    const pathText = parts.length > 0 ? `${current.text}.${parts.join(".")}`.replace(/\.\[\.\.\.\]/g, "[...]") : current.text;
    return { root: current.text, pathText };
  }
  return undefined;
}

function extractAssignmentTargetRoots(lhs: ts.Expression): Array<{ readonly root: string; readonly pathText: string }> {
  const unwrapped = unwrapExpr(lhs);
  if (ts.isArrayLiteralExpression(unwrapped)) {
    return unwrapped.elements.flatMap((el) =>
      ts.isOmittedExpression(el)
        ? []
        : ts.isSpreadElement(el)
          ? extractAssignmentTargetRoots(el.expression)
          : extractAssignmentTargetRoots(el),
    );
  }
  if (ts.isObjectLiteralExpression(unwrapped)) {
    const out: Array<{ readonly root: string; readonly pathText: string }> = [];
    for (const prop of unwrapped.properties) {
      if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        out.push({ root: prop.name.text, pathText: prop.name.text });
      } else if (ts.isPropertyAssignment(prop)) {
        out.push(...extractAssignmentTargetRoots(prop.initializer));
      } else if (ts.isSpreadAssignment(prop)) {
        out.push(...extractAssignmentTargetRoots(prop.expression));
      }
    }
    return out;
  }
  const single = extractRootIdentifier(unwrapped);
  return single ? [single] : [];
}

function findEnclosingAspectName(callNode: ts.CallExpression): string {
  let cur: ts.Node | undefined = callNode.parent;
  while (cur) {
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      return cur.name.text;
    }
    if (ts.isPropertyAssignment(cur)) {
      const k = propNameText(cur.name);
      if (k) return k;
    }
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return calleeLeafName(callNode.expression) ?? "anonymousAspect";
}

function extractReturnedExpression(body: ts.ConciseBody): ts.Expression | undefined {
  if (!ts.isBlock(body)) {
    return unwrapExpr(body);
  }
  for (const stmt of body.statements) {
    if (ts.isReturnStatement(stmt) && stmt.expression) {
      return unwrapExpr(stmt.expression);
    }
  }
  return undefined;
}

interface InvocationCallbackEntry {
  readonly fn: ts.FunctionLikeDeclaration;
  readonly allowedDiParams: ReadonlySet<string>;
  readonly stateful: ParsedStatefulOptIn;
  readonly aspectName: string;
}

function collectInvocationCallbacksFromBuilderCall(
  call: ts.CallExpression,
  inheritedStateful?: ParsedStatefulOptIn,
  inheritedAspectName?: string,
  inheritedDiParams?: ReadonlySet<string>,
): { readonly entries: InvocationCallbackEntry[]; readonly invalidStateful?: { readonly aspectName: string; readonly node: ts.Node } } {
  const leaf = calleeLeafName(call.expression);
  if (!leaf || !ASPECT_BUILDER_FUNCTIONS.has(leaf)) {
    return { entries: [] };
  }
  const aspectName = inheritedAspectName ?? findEnclosingAspectName(call);
  const ownStateful = parseStatefulFromMeta(call.arguments[0]);
  const effectiveStateful = ownStateful.present ? ownStateful : (inheritedStateful ?? { present: false });

  if (effectiveStateful.present && !effectiveStateful.validReason) {
    return {
      entries: [],
      invalidStateful: {
        aspectName,
        node: effectiveStateful.node ?? call.arguments[0] ?? call,
      },
    };
  }

  const diParams = new Set<string>(inheritedDiParams ?? []);
  const entries: InvocationCallbackEntry[] = [];

  if (leaf === "defineStaticAspect") {
    const handlerArg = call.arguments[1] ? unwrapExpr(call.arguments[1]) : undefined;
    if (handlerArg && (ts.isArrowFunction(handlerArg) || ts.isFunctionExpression(handlerArg))) {
      entries.push({
        fn: handlerArg,
        allowedDiParams: diParams,
        stateful: effectiveStateful,
        aspectName,
      });
    }
    return { entries };
  }

  if (leaf === "defineBoundaryAdvice") {
    const specArg = call.arguments[0] ? unwrapExpr(call.arguments[0]) : undefined;
    if (specArg && ts.isObjectLiteralExpression(specArg)) {
      for (const hookName of ["before", "afterSuccess", "afterFailure", "finally"] as const) {
        for (const prop of specArg.properties) {
          if (ts.isMethodDeclaration(prop) && propNameText(prop.name) === hookName) {
            entries.push({
              fn: prop,
              allowedDiParams: diParams,
              stateful: effectiveStateful,
              aspectName,
            });
          } else if (ts.isPropertyAssignment(prop) && propNameText(prop.name) === hookName) {
            const init = unwrapExpr(prop.initializer);
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              entries.push({
                fn: init,
                allowedDiParams: diParams,
                stateful: effectiveStateful,
                aspectName,
              });
            }
          }
        }
      }
    }
    return { entries };
  }

  if (leaf === "defineStaticAspectFactory") {
    const factoryArg = call.arguments[1] ? unwrapExpr(call.arguments[1]) : undefined;
    if (factoryArg && (ts.isArrowFunction(factoryArg) || ts.isFunctionExpression(factoryArg))) {
      const returned = extractReturnedExpression(factoryArg.body);
      if (returned) {
        if (ts.isCallExpression(returned)) {
          return collectInvocationCallbacksFromBuilderCall(returned, effectiveStateful, aspectName, diParams);
        }
        if (ts.isArrowFunction(returned) || ts.isFunctionExpression(returned)) {
          entries.push({
            fn: returned,
            allowedDiParams: diParams,
            stateful: effectiveStateful,
            aspectName,
          });
        }
      }
    }
    return { entries };
  }

  if (leaf === "defineInjectableAspect") {
    const diFactoryArg = call.arguments[1] ? unwrapExpr(call.arguments[1]) : undefined;
    if (diFactoryArg && (ts.isArrowFunction(diFactoryArg) || ts.isFunctionExpression(diFactoryArg))) {
      for (const param of diFactoryArg.parameters) {
        collectBindingIdentifiers(param.name, diParams);
      }
      const returned = extractReturnedExpression(diFactoryArg.body);
      if (returned) {
        if (ts.isCallExpression(returned)) {
          return collectInvocationCallbacksFromBuilderCall(returned, effectiveStateful, aspectName, diParams);
        }
        if (ts.isArrowFunction(returned) || ts.isFunctionExpression(returned)) {
          entries.push({
            fn: returned,
            allowedDiParams: diParams,
            stateful: effectiveStateful,
            aspectName,
          });
        }
      }
    }
    return { entries };
  }

  if (leaf === "defineInjectableAspectFactory") {
    const outerFactoryArg = call.arguments[1] ? unwrapExpr(call.arguments[1]) : undefined;
    if (outerFactoryArg && (ts.isArrowFunction(outerFactoryArg) || ts.isFunctionExpression(outerFactoryArg))) {
      const diFactoryExpr = extractReturnedExpression(outerFactoryArg.body);
      if (diFactoryExpr && (ts.isArrowFunction(diFactoryExpr) || ts.isFunctionExpression(diFactoryExpr))) {
        for (const param of diFactoryExpr.parameters) {
          collectBindingIdentifiers(param.name, diParams);
        }
        const returned = extractReturnedExpression(diFactoryExpr.body);
        if (returned) {
          if (ts.isCallExpression(returned)) {
            return collectInvocationCallbacksFromBuilderCall(returned, effectiveStateful, aspectName, diParams);
          }
          if (ts.isArrowFunction(returned) || ts.isFunctionExpression(returned)) {
            entries.push({
              fn: returned,
              allowedDiParams: diParams,
              stateful: effectiveStateful,
              aspectName,
            });
          }
        }
      }
    }
    return { entries };
  }

  return { entries };
}

/**
 * Metalama `[ImmutableType]` / `LAMA0870`–`LAMA0888` compile-time equivalent (`SC4051`):
 * Verifies that static aspects (`defineStaticAspect`, `defineStaticAspectFactory`,
 * `defineBoundaryAdvice`, `defineInjectableAspect`, `defineInjectableAspectFactory`)
 * do not mutate outer lexical variables, module singletons, or captured closure collections
 * inside per-invocation handlers unless `stateful: { reason: "<non-empty>" }` is explicitly declared.
 */
export async function scanAspectImmutability(sourceFiles: readonly SourceTextFile[]): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const meta = COMPILER_DIAGNOSTIC_CODES["aspect-mutable-closure-state"];

  for (const item of sourceFiles) {
    const norm = item.file.replaceAll("\\", "/").replace(/^\.\//, "");
    if (
      /(?:^|\/)(?:generated|dist|node_modules)\//.test(norm)
      || /\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)
    ) {
      continue;
    }
    if (
      !item.content.includes("defineStaticAspect")
      && !item.content.includes("defineBoundaryAdvice")
      && !item.content.includes("defineInjectableAspect")
      && !item.content.includes("defineModuleFabric")
      && !item.content.includes("defineControllerFabric")
      && !item.content.includes("defineTransitiveModuleFabric")
    ) {
      continue;
    }

    const sf = await ts.createSourceFile(item.file, item.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const inspectedInnerCalls = new Set<ts.CallExpression>();
    const fileAstHandleBindings = new Map<string, string>();
    const indexAstHandleBindings = (node: ts.Node): void => {
      if (
        (ts.isVariableDeclaration(node) || ts.isParameterDeclaration(node) || ts.isPropertyDeclaration(node))
        && ts.isIdentifier(node.name)
        && node.type
      ) {
        const handleType = detectCompilerAstHandleType(node.type, sf);
        if (handleType) {
          fileAstHandleBindings.set(node.name.text, handleType);
        }
      }
      ts.forEachChild(node, indexAstHandleBindings);
    };
    indexAstHandleBindings(sf);

    const pushViolation = (node: ts.Node, message: string, suggestion: string): void => {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      diagnostics.push({
        severity: "error",
        code: "aspect-mutable-closure-state",
        ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
        file: item.file,
        line: pos.line + 1,
        column: pos.character,
        message,
        suggestion,
      });
    };

    const scanDurableAstHandlesInBuilder = (builderNode: ts.CallExpression, ownerKind: "aspect" | "fabric", ownerName: string): void => {
      const reportedHandles = new Set<string>();
      const walk = (curr: ts.Node): void => {
        if ((ts.isParameterDeclaration(curr) || ts.isVariableDeclaration(curr)) && curr.type) {
          const handleType = detectCompilerAstHandleType(curr.type, sf);
          if (handleType) {
            const bindLabel = ts.isIdentifier(curr.name) ? curr.name.text : curr.name.getText(sf);
            const key = `decl:${bindLabel}:${handleType}`;
            if (!reportedHandles.has(key)) {
              reportedHandles.add(key);
              pushViolation(
                curr,
                `Static ${ownerKind} "${ownerName}" declares compiler AST handle "${bindLabel}: ${handleType}" ([Durable] violation).`,
                "Extract plain serializable string/JSON metadata at compile time instead of pinning live ts.Program / ts.SourceFile / ts.TypeChecker AST handles inside aspects or fabrics.",
              );
            }
          }
        } else if (ts.isIdentifier(curr) && fileAstHandleBindings.has(curr.text)) {
          const parent = curr.parent;
          const isTypeRef = parent !== undefined && (ts.isTypeReferenceNode(parent) || ts.isQualifiedName(parent));
          const isOwnDeclName =
            parent !== undefined
            && (ts.isVariableDeclaration(parent) || ts.isParameterDeclaration(parent) || ts.isPropertyDeclaration(parent))
            && parent.name === curr;
          if (!isTypeRef && !isOwnDeclName) {
            const handleType = fileAstHandleBindings.get(curr.text)!;
            const key = `ref:${curr.text}:${handleType}`;
            if (!reportedHandles.has(key)) {
              reportedHandles.add(key);
              pushViolation(
                curr,
                `Static ${ownerKind} "${ownerName}" captures outer compiler AST handle "${curr.text}" (${handleType}) ([Durable] violation).`,
                "Do not retain ts.Program / ts.SourceFile / ts.TypeChecker handles in aspect or fabric closures; pass immutable serializable descriptors instead.",
              );
            }
          }
        }
        ts.forEachChild(curr, walk);
      };
      walk(builderNode);
    };

    const scanMutationFunctionScope = (
      fn: ts.FunctionLikeDeclaration,
      allowedDiParams: ReadonlySet<string>,
      ownerKind: "aspect" | "fabric",
      ownerName: string,
    ): void => {
      const locals = collectLocalDeclarationsInScope(fn);
      const reportedBindings = new Set<string>();

      const checkTarget = (
        mutNode: ts.Node,
        root: string,
        description: string,
      ): void => {
        if (locals.has(root) || allowedDiParams.has(root)) {
          return;
        }
        if (reportedBindings.has(`${root}:${description}`)) {
          return;
        }
        reportedBindings.add(`${root}:${description}`);
        pushViolation(
          mutNode,
          ownerKind === "fabric"
            ? `Compile-time fabric "${ownerName}" mutates outer closure state "${description}"; fabrics must remain strictly pure and immutable (LAMA0870).`
            : `Static aspect "${ownerName}" mutates outer closure state "${description}" across invocations without declaring stateful.reason.`,
          ownerKind === "fabric"
            ? "Keep defineModuleFabric / defineControllerFabric / defineTransitiveModuleFabric declarations pure static value specifications with zero outer state mutation."
            : `Move shared mutable state into an application/request-scoped DI port via defineInjectableAspect({ deps: [...] }), or explicitly opt in via stateful: { reason: "..." }.`,
        );
      };

      const scanBody = (curr: ts.Node): void => {
        if (ts.isBinaryExpression(curr) && ASSIGNMENT_OPERATORS.has(curr.operatorToken.kind)) {
          for (const target of extractAssignmentTargetRoots(curr.left)) {
            checkTarget(curr, target.root, target.pathText);
          }
        } else if (
          (ts.isPrefixUnaryExpression(curr) || ts.isPostfixUnaryExpression(curr))
          && (curr.operator === ts.SyntaxKind.PlusPlusToken || curr.operator === ts.SyntaxKind.MinusMinusToken)
        ) {
          const target = extractRootIdentifier(curr.operand);
          if (target) {
            checkTarget(curr, target.root, target.pathText);
          }
        } else if (ts.isDeleteExpression(curr)) {
          const target = extractRootIdentifier(curr.expression);
          if (target) {
            checkTarget(curr, target.root, target.pathText);
          }
        } else if (ts.isCallExpression(curr) && ts.isPropertyAccessExpression(curr.expression)) {
          const methodName = curr.expression.name.text;
          if (MUTATING_COLLECTION_METHODS.has(methodName)) {
            const target = extractRootIdentifier(curr.expression.expression);
            if (target) {
              checkTarget(curr, target.root, `${target.pathText}.${methodName}()`);
            }
          }
          if (
            methodName === "assign"
            && ts.isIdentifier(curr.expression.expression)
            && curr.expression.expression.text === "Object"
            && curr.arguments[0]
          ) {
            const target = extractRootIdentifier(curr.arguments[0]);
            if (target) {
              checkTarget(curr, target.root, `Object.assign(${target.pathText}, ...)`);
            }
          }
        } else if (
          ts.isPropertyAccessExpression(curr)
          && ts.isIdentifier(curr.expression)
          && GLOBAL_MUTABLE_ROOTS.has(curr.expression.text)
          && curr.parent
          && ts.isBinaryExpression(curr.parent)
          && curr.parent.left === curr
          && ASSIGNMENT_OPERATORS.has(curr.parent.operatorToken.kind)
        ) {
          checkTarget(curr.parent, curr.expression.text, `${curr.expression.text}.${curr.name.text}`);
        }
        ts.forEachChild(curr, scanBody);
      };

      if (fn.body) {
        scanBody(fn.body);
      }
    };

    const visitFile = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && !inspectedInnerCalls.has(node)) {
        const leaf = calleeLeafName(node.expression);
        if (leaf && ASPECT_BUILDER_FUNCTIONS.has(leaf)) {
          // Mark nested builder calls so they are not double-scanned.
          const markInner = (inner: ts.Node): void => {
            if (inner !== node && ts.isCallExpression(inner)) {
              const innerLeaf = calleeLeafName(inner.expression);
              if (innerLeaf && ASPECT_BUILDER_FUNCTIONS.has(innerLeaf)) {
                inspectedInnerCalls.add(inner);
              }
            }
            ts.forEachChild(inner, markInner);
          };
          markInner(node);

          const ownerName = findEnclosingAspectName(node);
          scanDurableAstHandlesInBuilder(node, "aspect", ownerName);

          const collected = collectInvocationCallbacksFromBuilderCall(node);
          if (collected.invalidStateful) {
            pushViolation(
              collected.invalidStateful.node,
              `Static aspect "${collected.invalidStateful.aspectName}" declares stateful metadata without a non-empty audit justification in stateful.reason.`,
              `Provide a non-empty justification (e.g. stateful: { reason: "Bounded process-local sliding window counter" }) or refactor mutable state into an injected DI port.`,
            );
          }

          for (const entry of collected.entries) {
            if (entry.stateful.validReason) {
              continue;
            }
            scanMutationFunctionScope(entry.fn, entry.allowedDiParams, "aspect", entry.aspectName);
          }
        } else if (leaf && FABRIC_BUILDER_FUNCTIONS.has(leaf)) {
          inspectedInnerCalls.add(node);
          const fabricName = findEnclosingAspectName(node);
          scanDurableAstHandlesInBuilder(node, "fabric", fabricName);

          // Scan any enclosing factory function wrapping define*Fabric(...) AND any nested functions/getters/setters/IIFEs inside the fabric spec.
          let enclosingFn: ts.FunctionLikeDeclaration | undefined;
          let parentCursor: ts.Node | undefined = node.parent;
          while (parentCursor) {
            if (
              ts.isFunctionDeclaration(parentCursor)
              || ts.isFunctionExpression(parentCursor)
              || ts.isArrowFunction(parentCursor)
            ) {
              enclosingFn = parentCursor;
              break;
            }
            parentCursor = parentCursor.parent;
          }
          if (enclosingFn) {
            scanMutationFunctionScope(enclosingFn, new Set<string>(), "fabric", fabricName);
          } else {
            const scannedFns = new Set<ts.FunctionLikeDeclaration>();
            const walkFabric = (curr: ts.Node): void => {
              if (
                (ts.isArrowFunction(curr)
                  || ts.isFunctionExpression(curr)
                  || ts.isMethodDeclaration(curr)
                  || ts.isGetAccessorDeclaration(curr)
                  || ts.isSetAccessorDeclaration(curr))
                && !scannedFns.has(curr)
              ) {
                scannedFns.add(curr);
                scanMutationFunctionScope(curr, new Set<string>(), "fabric", fabricName);
              }
              ts.forEachChild(curr, walkFabric);
            };
            walkFabric(node);
          }
        }
      }
      ts.forEachChild(node, visitFile);
    };

    visitFile(sf);
  }

  return diagnostics;
}

export interface UnusedStaticAspectScanInput {
  readonly graph: ApplicationGraph;
  readonly sourceFiles: readonly SourceTextFile[];
  readonly defaultAspects?: DefaultAspectsConfig;
  readonly aspectPolicies?: readonly AspectPolicyConfig[];
  readonly fabrics?: readonly FabricConfig[];
}

function isAspectBuilderExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  if (ts.isCallExpression(unwrapped)) {
    const leaf = calleeLeafName(unwrapped.expression);
    return leaf !== undefined && ASPECT_BUILDER_FUNCTIONS.has(leaf);
  }
  if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
    const ret = extractReturnedExpression(unwrapped.body);
    return ret !== undefined && isAspectBuilderExpression(ret);
  }
  return false;
}

/**
 * Metalama unused-aspect governance equivalent (`SC4054`):
 * Detects exported project-local static aspects (`defineStaticAspect`, `defineBoundaryAdvice`,
 * `defineInjectableAspect`, `defineStaticAspectFactory`, `defineInjectableAspectFactory`)
 * in `src/` (excluding barrel `index.ts` and test files) that are never woven onto any
 * module, controller, route, command, or job boundary or referenced by `defaultAspects`,
 * `aspectPolicies`, or `fabrics`.
 */
export async function scanUnusedProjectStaticAspects(
  input: UnusedStaticAspectScanInput,
): Promise<Diagnostic[]> {
  const usedNames = new Set<string>();
  const recordName = (raw: string | undefined): void => {
    const trimmed = raw?.trim();
    if (trimmed) usedNames.add(trimmed);
  };

  for (const mod of input.graph.modules) {
    for (const asp of mod.aspects ?? []) recordName(asp.name);
    for (const w of mod.fabric?.weave ?? []) {
      recordName(w.aspect.name);
      for (const req of w.requires ?? []) recordName(req.name);
    }
    for (const ctrl of mod.controllers) {
      for (const asp of ctrl.aspects ?? []) recordName(asp.name);
      for (const w of ctrl.fabric?.weave ?? []) {
        recordName(w.aspect.name);
        for (const req of w.requires ?? []) recordName(req.name);
      }
      for (const route of ctrl.routes) {
        for (const asp of route.aspects ?? []) recordName(asp.name);
      }
    }
    for (const cmd of mod.commands) {
      for (const asp of cmd.aspects ?? []) recordName(asp.name);
    }
    for (const job of mod.jobs ?? []) {
      for (const asp of job.aspects ?? []) recordName(asp.name);
    }
  }

  for (const boundary of ["route", "command", "job"] as const) {
    for (const spec of input.defaultAspects?.[boundary] ?? []) {
      recordName(spec.name);
    }
  }
  for (const pol of input.aspectPolicies ?? []) {
    recordName(pol.aspect.name);
    for (const req of pol.requires ?? []) recordName(req.name);
  }
  for (const fab of input.fabrics ?? []) {
    for (const w of fab.weave ?? []) {
      recordName(w.aspect.name);
      for (const req of w.requires ?? []) recordName(req.name);
    }
  }

  const unusedMeta = COMPILER_DIAGNOSTIC_CODES["unused-static-aspect"];
  const diagnostics: Diagnostic[] = [];

  for (const item of input.sourceFiles) {
    const norm = item.file.replaceAll("\\", "/").replace(/^\.\//, "");
    if (
      /(?:^|\/)(?:generated|dist|node_modules|web|client|browser|frontend)\//.test(norm)
      || /\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)
      || /\.(?:svelte|vue)$/.test(norm)
      || /(?:^|\/)index\.(?:ts|mts|cts|tsx)$/.test(norm)
    ) {
      continue;
    }
    if (
      !item.content.includes("defineStaticAspect")
      && !item.content.includes("defineBoundaryAdvice")
      && !item.content.includes("defineInjectableAspect")
    ) {
      continue;
    }

    const sf = await ts.createSourceFile(item.file, item.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const stmt of sf.statements) {
      if (
        ts.isVariableStatement(stmt)
        && (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
      ) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          if (!isAspectBuilderExpression(decl.initializer)) continue;
          const sym = decl.name.text;
          if (usedNames.has(sym)) continue;
          const pos = sf.getLineAndCharacterOfPosition(decl.name.getStart(sf));
          diagnostics.push({
            severity: "warn",
            code: "unused-static-aspect",
            errorCode: unusedMeta?.code ?? "SC4054",
            ...(unusedMeta ? { docsUrl: unusedMeta.docsUrl } : {}),
            file: item.file,
            line: pos.line + 1,
            column: pos.character,
            message: `Exported project static aspect "${sym}" is never woven onto any module, controller, route, command, or job boundary.`,
            suggestion: `Weave "${sym}" explicitly or via a fabric/aspectPolicy, remove the dead aspect declaration, or suppress SC4054 with an audited reason if exported for external consumption.`,
          });
        }
      } else if (
        ts.isFunctionDeclaration(stmt)
        && stmt.name
        && (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
        && stmt.body
      ) {
        const ret = extractReturnedExpression(stmt.body);
        if (!ret || !isAspectBuilderExpression(ret)) continue;
        const sym = stmt.name.text;
        if (usedNames.has(sym)) continue;
        const pos = sf.getLineAndCharacterOfPosition(stmt.name.getStart(sf));
        diagnostics.push({
          severity: "warn",
          code: "unused-static-aspect",
          errorCode: unusedMeta?.code ?? "SC4054",
          ...(unusedMeta ? { docsUrl: unusedMeta.docsUrl } : {}),
          file: item.file,
          line: pos.line + 1,
          column: pos.character,
          message: `Exported project static aspect factory "${sym}" is never woven onto any module, controller, route, command, or job boundary.`,
          suggestion: `Weave "${sym}" explicitly or via a fabric/aspectPolicy, remove the dead aspect factory, or suppress SC4054 with an audited reason if exported for external consumption.`,
        });
      }
    }
  }

  return diagnostics;
}
