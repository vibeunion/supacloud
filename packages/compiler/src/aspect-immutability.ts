import * as ts from "@supacloud/db/typescript";
import type { SourceTextFile } from "./architecture-governance";
import type { Diagnostic } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

const ASPECT_BUILDER_FUNCTIONS = new Set([
  "defineStaticAspect",
  "defineStaticAspectFactory",
  "defineBoundaryAdvice",
  "defineInjectableAspect",
  "defineInjectableAspectFactory",
]);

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
    ) {
      continue;
    }

    const sf = await ts.createSourceFile(item.file, item.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const inspectedInnerCalls = new Set<ts.CallExpression>();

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
            const locals = collectLocalDeclarationsInScope(entry.fn);
            const reportedBindings = new Set<string>();

            const checkTarget = (
              mutNode: ts.Node,
              root: string,
              description: string,
            ): void => {
              if (locals.has(root) || entry.allowedDiParams.has(root)) {
                return;
              }
              if (reportedBindings.has(`${root}:${description}`)) {
                return;
              }
              reportedBindings.add(`${root}:${description}`);
              pushViolation(
                mutNode,
                `Static aspect "${entry.aspectName}" mutates outer closure state "${description}" across invocations without declaring stateful.reason.`,
                `Move shared mutable state into an application/request-scoped DI port via defineInjectableAspect({ deps: [...] }), or explicitly opt in via stateful: { reason: "..." }.`,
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

            if (entry.fn.body) {
              scanBody(entry.fn.body);
            }
          }
        }
      }
      ts.forEachChild(node, visitFile);
    };

    visitFile(sf);
  }

  return diagnostics;
}
