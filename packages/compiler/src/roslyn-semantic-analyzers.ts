/**
 * Roslyn `IOperation` & `Metalama.Patterns.Immutability` compile-time semantic analyzers:
 * - `SC6016` (`source-immutable-boundary-mutation`, `Metalama.Patterns.Immutability` `LAMA0870`-`LAMA0888`):
 *   Forbids in-place mutation of Route / `@Command` / `@Job` boundary parameters, `RequestContext` / `JobContext`,
 *   and `@Immutable()` / `ImmutableValue` domain DTOs.
 * - `SC6017` (`source-missing-abort-signal`, Roslyn `CA2016` Forward `CancellationToken`):
 *   Detects unforwarded `AbortSignal` into `fetch(...)` or `{ signal?: AbortSignal }`-accepting I/O calls
 *   inside functions/handlers holding an `AbortSignal` or `.signal: AbortSignal` context, with `forward_abort_signal` QuickFix.
 * - `SC6018` (`source-unmanaged-disposable`, Roslyn `CA2000` Dispose Objects Before Losing Scope):
 *   Detects `Disposable` / `AsyncDisposable` (`[Symbol.dispose]` / `[Symbol.asyncDispose]`) resources bound via
 *   `const` / `let` instead of `using` / `await using` when neither returned, stored, nor explicitly disposed,
 *   with `convert_to_using` QuickFix.
 */
import * as ts from "@supacloud/db/typescript";
import type { Diagnostic, DiagnosticFix } from "./types";

const ROUTE_METHOD_DECORATORS = new Set<string>([
  "Get",
  "Post",
  "Put",
  "Patch",
  "Delete",
  "Head",
  "Options",
  "Sse",
  "Ndjson",
]);

const COMMAND_OR_JOB_ENTRY_METHODS = new Set<string>(["execute", "run", "handle"]);

const MUTATING_COLLECTION_METHODS = new Set<string>([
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
  "clear",
  "append",
  "delete",
]);

const ASSIGNMENT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

const IGNORED_SIGNAL_CALLEE_METHODS = new Set<string>([
  "addEventListener",
  "removeEventListener",
  "abort",
  "throwIfAborted",
]);

function unwrapExpr(node: ts.Expression): ts.Expression {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isTypeAssertion(cur)
    || ts.isNonNullExpression(cur)
    || ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function getDecoratorsOf(node: ts.Node): readonly ts.Decorator[] {
  return ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [];
}

function decoratorNameOf(dec: ts.Decorator): string | undefined {
  const expr = dec.expression;
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isCallExpression(expr)) {
    if (ts.isIdentifier(expr.expression)) return expr.expression.text;
    if (ts.isPropertyAccessExpression(expr.expression)) return expr.expression.name.text;
  }
  return undefined;
}

function hasDecoratorNamed(node: ts.Node, names: ReadonlySet<string> | string): boolean {
  for (const dec of getDecoratorsOf(node)) {
    const name = decoratorNameOf(dec);
    if (!name) continue;
    if (typeof names === "string" ? name === names : names.has(name)) return true;
  }
  return false;
}

function collectBoundParameterIdentifiers(nameNode: ts.BindingName | undefined, out: Set<ts.Node>): void {
  if (!nameNode) return;
  if (ts.isIdentifier(nameNode)) {
    out.add(nameNode.parent);
    return;
  }
  for (const el of nameNode.elements) {
    if (ts.isBindingElement(el)) {
      collectBoundParameterIdentifiers(el.name, out);
    }
  }
}

interface RootedAccessChain {
  readonly root: ts.Expression;
  readonly depth: number;
}

function extractRootedAccessChain(raw: ts.Expression): RootedAccessChain {
  let cur = unwrapExpr(raw);
  let depth = 0;
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    depth += 1;
    cur = unwrapExpr(cur.expression);
  }
  return { root: cur, depth };
}

async function isTypeImmutableMarked(
  type: ts.Type,
  checker: ts.TypeChecker,
  seen = new Set<ts.Type>(),
): Promise<boolean> {
  if (!type || (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return false;
  }
  if (seen.has(type)) return false;
  seen.add(type);

  if (type.isUnionType() || type.isIntersectionType()) {
    const parts = await type.getTypes();
    for (const part of parts) {
      if (await isTypeImmutableMarked(part, checker, seen)) return true;
    }
  }

  const brandProp = await type.getProperty("__supacloudImmutableBrand");
  if (brandProp) return true;

  const sym = await type.getSymbol();
  if (sym) {
    const decls = await ts.declarationsOf(sym);
    for (const d of decls) {
      if (ts.isClassDeclaration(d) && hasDecoratorNamed(d, "Immutable")) {
        return true;
      }
      if (ts.isInterfaceDeclaration(d) && d.name.text === "ImmutableValue") {
        return true;
      }
    }
  }
  return false;
}

function isObjectMutatorHelperCall(call: ts.CallExpression): boolean {
  const callee = unwrapExpr(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const recv = unwrapExpr(callee.expression);
  if (!ts.isIdentifier(recv)) return false;
  const method = callee.name.text;
  if (recv.text === "Object") {
    return method === "assign" || method === "defineProperty" || method === "defineProperties";
  }
  if (recv.text === "Reflect") {
    return method === "set" || method === "deleteProperty";
  }
  return false;
}

async function typeIncludesAbortSignal(type: ts.Type): Promise<boolean> {
  if (!type || (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return false;
  }
  if (type.isUnionType()) {
    const branches = await type.getTypes();
    for (const b of branches) {
      if (await typeIncludesAbortSignal(b)) return true;
    }
    return false;
  }
  const sym = await type.getSymbol();
  if (sym?.name === "AbortSignal") return true;
  const abortedProp = await type.getProperty("aborted");
  const onabortProp = await type.getProperty("onabort");
  const reasonProp = await type.getProperty("reason");
  return Boolean(abortedProp && (onabortProp || reasonProp));
}

async function typeExposesAbortSignalProperty(type: ts.Type, checker: ts.TypeChecker, loc: ts.Node): Promise<boolean> {
  if (!type || (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return false;
  }
  if (type.isUnionType()) {
    const branches = await type.getTypes();
    for (const branch of branches) {
      if ((branch.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0) continue;
      if (await typeExposesAbortSignalProperty(branch, checker, loc)) return true;
    }
    return false;
  }
  const sigProp = await type.getProperty("signal");
  if (!sigProp) return false;
  const sigType = await checker.getTypeOfSymbolAtLocation(sigProp, loc);
  return await typeIncludesAbortSignal(sigType);
}

interface AvailableSignalBinding {
  readonly signalExpr: string;
  readonly guaranteedDefined: boolean;
}

async function findFunctionAbortSignalBinding(
  fn: ts.FunctionLikeDeclaration,
  checker: ts.TypeChecker,
): Promise<AvailableSignalBinding | undefined> {
  for (const param of fn.parameters) {
    if (!param.name) continue;
    if (ts.isIdentifier(param.name)) {
      const pType = await checker.getTypeAtLocation(param);
      if (await typeIncludesAbortSignal(pType)) {
        const isOptional = Boolean(param.questionToken)
          || (pType.isUnionType() && (await pType.getTypes()).some((t) => (t.flags & ts.TypeFlags.Undefined) !== 0));
        return { signalExpr: param.name.text, guaranteedDefined: !isOptional };
      }
      if (await typeExposesAbortSignalProperty(pType, checker, param)) {
        const sigProp = await pType.getProperty("signal");
        const sigType = sigProp ? await checker.getTypeOfSymbolAtLocation(sigProp, param) : undefined;
        const isOptional = Boolean(param.questionToken)
          || Boolean(sigType?.isUnionType() && (await sigType.getTypes()).some((t) => (t.flags & ts.TypeFlags.Undefined) !== 0));
        return {
          signalExpr: param.questionToken ? `${param.name.text}?.signal` : `${param.name.text}.signal`,
          guaranteedDefined: !isOptional,
        };
      }
    } else if (ts.isObjectBindingPattern(param.name)) {
      for (const el of param.name.elements) {
        if (el.name && ts.isIdentifier(el.name)) {
          const elType = await checker.getTypeAtLocation(el);
          if (await typeIncludesAbortSignal(elType)) {
            return { signalExpr: el.name.text, guaranteedDefined: false };
          }
        }
      }
    }
  }
  return undefined;
}

function isGlobalFetchCall(call: ts.CallExpression): boolean {
  const callee = unwrapExpr(call.expression);
  if (ts.isIdentifier(callee) && callee.text === "fetch") return true;
  if (
    ts.isPropertyAccessExpression(callee)
    && callee.name.text === "fetch"
    && ts.isIdentifier(callee.expression)
    && (callee.expression.text === "globalThis" || callee.expression.text === "window" || callee.expression.text === "self")
  ) {
    return true;
  }
  return false;
}

function objectLiteralHasSignalProperty(obj: ts.ObjectLiteralExpression): boolean {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : "";
      if (name === "signal") return true;
    }
  }
  return false;
}

async function callAlreadyPassesAbortSignal(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
): Promise<boolean> {
  for (const arg of call.arguments) {
    if (ts.isSpreadElement(arg)) return true;
    const unwrapped = unwrapExpr(arg);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      if (objectLiteralHasSignalProperty(unwrapped)) return true;
      for (const prop of unwrapped.properties) {
        if (ts.isSpreadAssignment(prop)) {
          const spreadType = await checker.getTypeAtLocation(prop.expression);
          if (await typeExposesAbortSignalProperty(spreadType, checker, prop.expression)) {
            return true;
          }
        }
      }
      continue;
    }
    const argType = await checker.getTypeAtLocation(unwrapped);
    if (await typeIncludesAbortSignal(argType)) return true;
    if (!ts.isStringLiteral(unwrapped) && !ts.isNoSubstitutionTemplateLiteral(unwrapped) && !ts.isNumericLiteral(unwrapped)) {
      if (await typeExposesAbortSignalProperty(argType, checker, unwrapped)) return true;
    }
  }
  return false;
}

interface DisposableInspection {
  readonly hasSyncDispose: boolean;
  readonly hasAsyncDispose: boolean;
}

async function inspectDisposableType(
  type: ts.Type,
  seen = new Set<ts.Type>(),
): Promise<DisposableInspection> {
  if (!type || (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Primitive)) !== 0) {
    return { hasSyncDispose: false, hasAsyncDispose: false };
  }
  if (seen.has(type)) return { hasSyncDispose: false, hasAsyncDispose: false };
  seen.add(type);

  if (type.isUnionType()) {
    const branches = await type.getTypes();
    const nonNull = branches.filter((b) => (b.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0);
    if (nonNull.length === 0) return { hasSyncDispose: false, hasAsyncDispose: false };
    let allDisposable = true;
    let anySync = false;
    let anyAsync = false;
    for (const b of nonNull) {
      const sub = await inspectDisposableType(b, seen);
      if (!sub.hasSyncDispose && !sub.hasAsyncDispose) {
        allDisposable = false;
        break;
      }
      if (sub.hasSyncDispose) anySync = true;
      if (sub.hasAsyncDispose) anyAsync = true;
    }
    return allDisposable ? { hasSyncDispose: anySync, hasAsyncDispose: anyAsync } : { hasSyncDispose: false, hasAsyncDispose: false };
  }

  let hasSyncDispose = false;
  let hasAsyncDispose = false;
  const props = await type.getProperties();
  for (const p of props) {
    const name = p.name;
    if (name === "__@dispose" || name.startsWith("__@dispose@") || name === "[Symbol.dispose]") {
      hasSyncDispose = true;
    } else if (name === "__@asyncDispose" || name.startsWith("__@asyncDispose@") || name === "[Symbol.asyncDispose]") {
      hasAsyncDispose = true;
    }
  }
  if (!hasSyncDispose && !hasAsyncDispose) {
    const sym = await type.getSymbol();
    const decls = sym ? await ts.declarationsOf(sym) : [];
    for (const d of decls) {
      if (ts.isInterfaceDeclaration(d) || ts.isClassDeclaration(d) || ts.isTypeLiteralNode(d)) {
        for (const m of d.members) {
          const mName = (m as { readonly name?: ts.PropertyName }).name;
          if (mName && ts.isComputedPropertyName(mName)) {
            const expr = unwrapExpr(mName.expression);
            if (
              ts.isPropertyAccessExpression(expr)
              && ts.isIdentifier(unwrapExpr(expr.expression))
              && (unwrapExpr(expr.expression) as ts.Identifier).text === "Symbol"
            ) {
              if (expr.name.text === "dispose") hasSyncDispose = true;
              else if (expr.name.text === "asyncDispose") hasAsyncDispose = true;
            }
          }
        }
      }
    }
  }
  return { hasSyncDispose, hasAsyncDispose };
}

function variableEscapesOrIsDisposedInScope(scopeNode: ts.Node, varName: string, declNode: ts.VariableDeclaration): boolean {
  let handled = false;
  const DISPOSE_METHODS = new Set(["dispose", "disposeAsync", "end", "close", "destroy", "release"]);
  const STACK_OWNERSHIP_METHODS = new Set(["use", "adopt", "push", "add", "set"]);

  const check = (node: ts.Node): void => {
    if (handled || node === declNode) return;
    if (ts.isReturnStatement(node) && node.expression) {
      const checkRet = (n: ts.Node): void => {
        if (handled) return;
        if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
          return;
        }
        if (ts.isCallExpression(n)) {
          for (const arg of n.arguments) checkRet(arg);
          return;
        }
        if (ts.isIdentifier(n) && n.text === varName) {
          handled = true;
          return;
        }
        ts.forEachChild(n, checkRet);
      };
      checkRet(node.expression);
      if (handled) return;
    }
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(unwrapExpr(node.right))
      && (unwrapExpr(node.right) as ts.Identifier).text === varName
    ) {
      handled = true;
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      if (
        ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(unwrapExpr(callee.expression))
        && (unwrapExpr(callee.expression) as ts.Identifier).text === varName
        && DISPOSE_METHODS.has(callee.name.text)
      ) {
        handled = true;
        return;
      }
      if (
        ts.isElementAccessExpression(callee)
        && ts.isIdentifier(unwrapExpr(callee.expression))
        && (unwrapExpr(callee.expression) as ts.Identifier).text === varName
      ) {
        handled = true;
        return;
      }
      if (
        ts.isPropertyAccessExpression(callee)
        && STACK_OWNERSHIP_METHODS.has(callee.name.text)
        && node.arguments.some((a) => !ts.isSpreadElement(a) && ts.isIdentifier(unwrapExpr(a)) && (unwrapExpr(a) as ts.Identifier).text === varName)
      ) {
        handled = true;
        return;
      }
    }
    ts.forEachChild(node, check);
  };
  ts.forEachChild(scopeNode, check);
  return handled;
}

export async function scanRoslynFlowAndImmutabilitySemantics(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  file: string,
  docsPrefix: string,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const lineOf = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  const pushDiag = (
    code: "source-immutable-boundary-mutation" | "source-missing-abort-signal" | "source-unmanaged-disposable",
    errorCode: "SC6016" | "SC6017" | "SC6018",
    node: ts.Node,
    message: string,
    suggestion?: string,
    fix?: DiagnosticFix,
  ): void => {
    diagnostics.push({
      severity: "error",
      code,
      errorCode,
      docsUrl: `${docsPrefix}${errorCode}`,
      file,
      line: lineOf(node),
      message,
      ...(suggestion ? { suggestion } : {}),
      ...(fix ? { fix } : {}),
    });
  };

  // Collect boundary handler parameter declarations across @Controller, @Command, and @Job classes
  const boundaryParamDecls = new Set<ts.Node>();
  const immutableClassNodes = new Set<ts.ClassDeclaration>();

  const collectBoundaryDeclarations = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) {
      const isCtrl = hasDecoratorNamed(node, "Controller");
      const isCmd = hasDecoratorNamed(node, "Command");
      const isJob = hasDecoratorNamed(node, "Job");
      const isImm = hasDecoratorNamed(node, "Immutable");
      if (isImm) immutableClassNodes.add(node);

      if (isCtrl || isCmd || isJob) {
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member) || !member.body) continue;
          const mName = member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
            ? member.name.text
            : "";
          const isBoundaryMethod =
            (isCtrl && hasDecoratorNamed(member, ROUTE_METHOD_DECORATORS))
            || ((isCmd || isJob) && COMMAND_OR_JOB_ENTRY_METHODS.has(mName));
          if (isBoundaryMethod) {
            for (const p of member.parameters) {
              boundaryParamDecls.add(p);
              collectBoundParameterIdentifiers(p.name, boundaryParamDecls);
            }
          }
        }
      }
    }
    ts.forEachChild(node, collectBoundaryDeclarations);
  };
  collectBoundaryDeclarations(source);

  const resolveImmutableMutationLabel = async (
    targetExpr: ts.Expression,
    requireDepthForRoot: boolean,
    enclosingImmutableClass: ts.ClassDeclaration | undefined,
    insideConstructor: boolean,
  ): Promise<string | undefined> => {
    const unwrappedTarget = unwrapExpr(targetExpr);
    if (!requireDepthForRoot || ts.isPropertyAccessExpression(unwrappedTarget) || ts.isElementAccessExpression(unwrappedTarget)) {
      const receiver = ts.isPropertyAccessExpression(unwrappedTarget) || ts.isElementAccessExpression(unwrappedTarget)
        ? unwrapExpr(unwrappedTarget.expression)
        : unwrappedTarget;
      const recvType = await checker.getTypeAtLocation(receiver);
      if (await isTypeImmutableMarked(recvType, checker)) {
        if (receiver.kind === ts.SyntaxKind.ThisKeyword && enclosingImmutableClass && insideConstructor) {
          return undefined;
        }
        return `@Immutable value "${receiver.getText(source)}"`;
      }
    }

    const { root, depth } = extractRootedAccessChain(unwrappedTarget);
    if (requireDepthForRoot && depth === 0) {
      const directType = await checker.getTypeAtLocation(root);
      if (await isTypeImmutableMarked(directType, checker)) {
        if (root.kind === ts.SyntaxKind.ThisKeyword && enclosingImmutableClass && insideConstructor) {
          return undefined;
        }
        return `@Immutable value "${root.getText(source)}"`;
      }
      return undefined;
    }

    if (root.kind === ts.SyntaxKind.ThisKeyword && enclosingImmutableClass && !insideConstructor) {
      return `@Immutable instance "this" (${enclosingImmutableClass.name?.text ?? "anonymous"})`;
    }

    if (ts.isIdentifier(root)) {
      const sym = await checker.getSymbolAtLocation(root);
      const decls = sym ? await ts.declarationsOf(sym) : [];
      if (decls.some((d) => boundaryParamDecls.has(d))) {
        let firstProp: string | undefined;
        let cursor = unwrappedTarget;
        while (ts.isPropertyAccessExpression(cursor) || ts.isElementAccessExpression(cursor)) {
          if (ts.isPropertyAccessExpression(cursor)) firstProp = cursor.name.text;
          cursor = unwrapExpr(cursor.expression);
        }
        const rootType = await checker.getTypeAtLocation(root);
        if (firstProp === "set" && await checker.getPropertyOfType(rootType, "set")) return undefined;
        return `immutable boundary input "${root.text}"`;
      }
      const rootType = await checker.getTypeAtLocation(root);
      if (depth > 0 && (await isTypeImmutableMarked(rootType, checker))) {
        return `@Immutable value "${root.text}"`;
      }
    }
    return undefined;
  };

  const walk = async (
    node: ts.Node,
    enclosingImmutableClass: ts.ClassDeclaration | undefined,
    insideConstructor: boolean,
    activeSignal: AvailableSignalBinding | undefined,
  ): Promise<void> => {
    let nextImmClass = enclosingImmutableClass;
    let nextInCtor = insideConstructor;
    let nextSignal = activeSignal;

    if (ts.isClassDeclaration(node)) {
      nextImmClass = immutableClassNodes.has(node) ? node : undefined;
      nextInCtor = false;
    } else if (ts.isConstructorDeclaration(node)) {
      nextInCtor = true;
      nextSignal = await findFunctionAbortSignalBinding(node, checker);
    } else if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
      if (ts.isMethodDeclaration(node)) nextInCtor = false;
      nextSignal = await findFunctionAbortSignalBinding(node, checker);
    } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const ownSignal = await findFunctionAbortSignalBinding(node, checker);
      if (ownSignal) nextSignal = ownSignal;
    }

    // 1. SC6016: Metalama.Patterns.Immutability & boundary parameter immutability
    if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
      const lhs = unwrapExpr(node.left);
      const isDirectParamReassign = ts.isIdentifier(lhs);
      let label: string | undefined;
      if (isDirectParamReassign) {
        const sym = await checker.getSymbolAtLocation(lhs);
        const decls = sym ? await ts.declarationsOf(sym) : [];
        if (decls.some((d) => boundaryParamDecls.has(d))) {
          label = `immutable boundary parameter "${lhs.text}"`;
        }
      } else {
        label = await resolveImmutableMutationLabel(lhs, true, nextImmClass, nextInCtor);
      }
      if (label) {
        pushDiag(
          "source-immutable-boundary-mutation",
          "SC6016",
          node,
          `Cannot mutate ${label} in place ("${node.left.getText(source)}"). Clone or project a new object instead.`,
          "Create a shallow/deep copy (`{ ...input, ... }` or `structuredClone(input)`) instead of mutating boundary inputs or @Immutable DTOs.",
        );
      }
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      const operand = unwrapExpr(node.operand);
      const isDirectIdent = ts.isIdentifier(operand);
      let label: string | undefined;
      if (isDirectIdent) {
        const sym = await checker.getSymbolAtLocation(operand);
        const decls = sym ? await ts.declarationsOf(sym) : [];
        if (decls.some((d) => boundaryParamDecls.has(d))) {
          label = `immutable boundary parameter "${operand.text}"`;
        }
      } else {
        label = await resolveImmutableMutationLabel(operand, true, nextImmClass, nextInCtor);
      }
      if (label) {
        pushDiag(
          "source-immutable-boundary-mutation",
          "SC6016",
          node,
          `Cannot increment/decrement ${label} in place ("${node.getText(source)}").`,
          "Derive a new local variable instead of mutating boundary inputs or @Immutable DTOs.",
        );
      }
    } else if (ts.isDeleteExpression(node)) {
      const label = await resolveImmutableMutationLabel(node.expression, true, nextImmClass, nextInCtor);
      if (label) {
        pushDiag(
          "source-immutable-boundary-mutation",
          "SC6016",
          node,
          `Cannot delete properties from ${label} ("${node.getText(source)}").`,
          "Destructure or project a new object without the omitted property instead of using `delete` on immutable values.",
        );
      }
    } else if (ts.isCallExpression(node)) {
      if (isObjectMutatorHelperCall(node) && node.arguments[0] && !ts.isSpreadElement(node.arguments[0])) {
        const targetArg = node.arguments[0];
        const label = await resolveImmutableMutationLabel(targetArg, false, nextImmClass, nextInCtor);
        if (label) {
          pushDiag(
            "source-immutable-boundary-mutation",
            "SC6016",
            node,
            `Cannot mutate ${label} via "${node.expression.getText(source)}(...)".`,
            "Pass a fresh target object (`Object.assign({}, input, patch)` or `{ ...input, ...patch }`).",
          );
        }
      } else {
        const callee = unwrapExpr(node.expression);
        if (ts.isPropertyAccessExpression(callee) && MUTATING_COLLECTION_METHODS.has(callee.name.text)) {
          const label = await resolveImmutableMutationLabel(callee.expression, false, nextImmClass, nextInCtor);
          if (label) {
            pushDiag(
              "source-immutable-boundary-mutation",
              "SC6016",
              node,
              `Cannot call mutating method ".${callee.name.text}(...)" on ${label}.`,
              "Copy the collection first (e.g. `[...items]` / `items.toSorted()` / `new Map(entries)`) before mutating.",
            );
          }
        }
      }

      // 2. SC6017: Roslyn CA2016 — Forward AbortSignal into signal-accepting async I/O calls
      if (nextSignal) {
        const callee = unwrapExpr(node.expression);
        const methodLeaf = ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : ts.isIdentifier(callee)
            ? callee.text
            : "";
        if (!IGNORED_SIGNAL_CALLEE_METHODS.has(methodLeaf) && !(await callAlreadyPassesAbortSignal(node, checker))) {
          const propValueCode = nextSignal.guaranteedDefined
            ? `signal: ${nextSignal.signalExpr}`
            : `...(${nextSignal.signalExpr} ? { signal: ${nextSignal.signalExpr} } : {})`;
          const newBagCode = `{ ${propValueCode} }`;

          if (isGlobalFetchCall(node) && node.arguments.length >= 1 && node.arguments.length <= 2) {
            const secondArg = node.arguments[1] ? unwrapExpr(node.arguments[1]) : undefined;
            if (node.arguments.length === 1) {
              const line = lineOf(node);
              pushDiag(
                "source-missing-abort-signal",
                "SC6017",
                node,
                `Call to "fetch(...)" omits available AbortSignal "${nextSignal.signalExpr}" (Roslyn CA2016). Forward signal so client/job cancellation aborts outbound I/O.`,
                `Pass ${newBagCode} as the second argument to fetch(...).`,
                {
                  type: "forward_abort_signal",
                  targetFile: file,
                  line,
                  callText: node.getText(source),
                  signalExpr: nextSignal.signalExpr,
                  guaranteedDefined: nextSignal.guaranteedDefined,
                  mode: "append-options-arg",
                },
              );
            } else if (secondArg && ts.isObjectLiteralExpression(secondArg)) {
              const line = lineOf(node);
              pushDiag(
                "source-missing-abort-signal",
                "SC6017",
                node,
                `Call to "fetch(...)" omits available AbortSignal "${nextSignal.signalExpr}" in RequestInit options (Roslyn CA2016).`,
                `Add "${propValueCode}" to the fetch RequestInit object.`,
                {
                  type: "forward_abort_signal",
                  targetFile: file,
                  line,
                  callText: node.getText(source),
                  signalExpr: nextSignal.signalExpr,
                  guaranteedDefined: nextSignal.guaranteedDefined,
                  mode: "inject-options-prop",
                },
              );
            }
          } else if (!isGlobalFetchCall(node)) {
            const sig = await checker.getResolvedSignature(node);
            const sigParams = (await sig?.getParameters()) ?? [];
            const argCount = node.arguments.length;
            if (sigParams.length > argCount) {
              const nextParam = sigParams[argCount]!;
              const nextParamType = await checker.getTypeOfSymbolAtLocation(nextParam, node);
              if (await typeExposesAbortSignalProperty(nextParamType, checker, node)) {
                const line = lineOf(node);
                pushDiag(
                  "source-missing-abort-signal",
                  "SC6017",
                  node,
                  `Call to "${node.expression.getText(source)}(...)" omits trailing options parameter accepting AbortSignal ("${nextSignal.signalExpr}").`,
                  `Forward ${newBagCode} to propagate cancellation.`,
                  {
                    type: "forward_abort_signal",
                    targetFile: file,
                    line,
                    callText: node.getText(source),
                    signalExpr: nextSignal.signalExpr,
                    guaranteedDefined: nextSignal.guaranteedDefined,
                    mode: "append-options-arg",
                  },
                );
              } else if (nextSignal.guaranteedDefined && (await typeIncludesAbortSignal(nextParamType))) {
                const line = lineOf(node);
                pushDiag(
                  "source-missing-abort-signal",
                  "SC6017",
                  node,
                  `Call to "${node.expression.getText(source)}(...)" omits optional AbortSignal parameter ("${nextSignal.signalExpr}").`,
                  `Pass ${nextSignal.signalExpr} to propagate cancellation.`,
                  {
                    type: "forward_abort_signal",
                    targetFile: file,
                    line,
                    callText: node.getText(source),
                    signalExpr: nextSignal.signalExpr,
                    guaranteedDefined: true,
                    mode: "append-direct-arg",
                  },
                );
              }
            } else if (argCount > 0 && sigParams.length >= argCount) {
              const lastArg = unwrapExpr(node.arguments[argCount - 1]!);
              if (ts.isObjectLiteralExpression(lastArg)) {
                const lastParam = sigParams[argCount - 1]!;
                const lastParamType = await checker.getTypeOfSymbolAtLocation(lastParam, node);
                if (await typeExposesAbortSignalProperty(lastParamType, checker, node)) {
                  const line = lineOf(node);
                  pushDiag(
                    "source-missing-abort-signal",
                    "SC6017",
                    node,
                    `Call to "${node.expression.getText(source)}(...)" omits AbortSignal "${nextSignal.signalExpr}" in options object.`,
                    `Add "${propValueCode}" to the options argument.`,
                    {
                      type: "forward_abort_signal",
                      targetFile: file,
                      line,
                      callText: node.getText(source),
                      signalExpr: nextSignal.signalExpr,
                      guaranteedDefined: nextSignal.guaranteedDefined,
                      mode: "inject-options-prop",
                    },
                  );
                }
              }
            }
          }
        }
      }
    } else if (
      // 3. SC6018: Roslyn CA2000 — Unmanaged Disposable / AsyncDisposable bound with const/let instead of using/await using
      ts.isVariableStatement(node)
      && !ts.isSourceFile(node.parent)
      && (node.declarationList.flags & ts.NodeFlags.Using) === 0
    ) {
      const decls = node.declarationList.declarations;
      for (const decl of decls) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const initType = await checker.getTypeAtLocation(decl.initializer);
        const disp = await inspectDisposableType(initType);
        if (!disp.hasSyncDispose && !disp.hasAsyncDispose) continue;
        if (variableEscapesOrIsDisposedInScope(node.parent, decl.name.text, decl)) continue;

        const isAsyncOnly = disp.hasAsyncDispose && !disp.hasSyncDispose;
        const kw = isAsyncOnly ? "await using" : "using";
        const line = lineOf(decl);
        pushDiag(
          "source-unmanaged-disposable",
          "SC6018",
          decl,
          `Disposable resource "${decl.name.text}" is bound with "${(node.declarationList.flags & ts.NodeFlags.Const) !== 0 ? "const" : "let"}" instead of "${kw}" and is not explicitly disposed before leaving scope (Roslyn CA2000).`,
          `Bind "${decl.name.text}" with "${kw} ${decl.name.text} = ..." for deterministic block-exit disposal.`,
          decls.length === 1
            ? {
                type: "convert_to_using",
                targetFile: file,
                line,
                variableName: decl.name.text,
                isAsync: isAsyncOnly,
              }
            : undefined,
        );
      }
    }

    await ts.forEachChildAsync(node, (child) => walk(child, nextImmClass, nextInCtor, nextSignal));
  };

  await walk(source, undefined, false, undefined);
  return diagnostics;
}
