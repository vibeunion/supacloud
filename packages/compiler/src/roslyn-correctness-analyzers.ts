/**
 * Roslyn & `.NET 9 / 10.2` Metrics Cardinality, Correctness, and Security Semantic Analyzers:
 * - `SC6025` (`metrics-unbounded-cardinality-tag`, `.NET Diagnostics.Metrics` + OTel Cardinality Gate):
 *   Flags `createMetricsAspect({ extractDimensions })`, `injectableMetricsAspect({ extractDimensions })`,
 *   `MetricsCollector.recordStart({ dimensions })`, and `StructuredMetricSink.recordMetric({ tags })`
 *   when attaching unbounded identifier keys (`userId`, `tenantId`, `requestId`, `traceId`, `email`, `ssn`, etc.)
 *   with dynamic values or ZModel `@pii` / `@deny` fields.
 * - `SC6026` (`source-suspicious-self-operation`, Roslyn `CA2245` + `CA1508`):
 *   Flags pure self-assignments (`x = x`, `this.prop = this.prop`), tautological/contradictory
 *   self-comparisons (`x === x`, `x !== x`, `a < a`), and duplicate `if / else if` branch conditions.
 * - `SC6027` (`source-dynamic-regex-redos`, Roslyn `CA3012` Security Regex Injection / ReDoS Gate):
 *   Flags `new RegExp(pattern)` / `RegExp(pattern)` with non-constant dynamic patterns inside governed
 *   `@Controller`, `@Command`, `@Job`, `@Injectable`, or static `Aspect` execution paths.
 */
import * as ts from "@supacloud/db/typescript";
import { loadProjectZModelTaxonomy, type ZModelDataTaxonomy } from "./roslyn-compliance-analyzers";
import { analyzeStaticRegexReDoS } from "./static-regex-redos";
import { isHighCardinalityMetricTagKey } from "./structured-metrics-aot";
import type { Diagnostic } from "./types";

const GOVERNED_CLASS_DECORATORS = new Set<string>([
  "Controller",
  "Command",
  "Job",
  "Injectable",
]);

const ASPECT_BUILDER_CALLS = new Set<string>([
  "defineStaticAspect",
  "defineBoundaryAdvice",
  "defineInjectableAspect",
  "defineStaticAspectFactory",
  "defineInjectableAspectFactory",
]);

const METRICS_ASPECT_FACTORIES = new Set<string>([
  "createMetricsAspect",
  "injectableMetricsAspect",
]);

const SELF_COMPARISON_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
]);

function unwrapParenAndType(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function getPropertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function hasGovernedClassDecorator(cls: ts.ClassLikeDeclaration): boolean {
  const modifiers = cls.modifiers;
  if (!modifiers) return false;
  for (const mod of modifiers) {
    if (!ts.isDecorator(mod)) continue;
    const expr = mod.expression;
    const target = ts.isCallExpression(expr) ? expr.expression : expr;
    if (ts.isIdentifier(target) && GOVERNED_CLASS_DECORATORS.has(target.text)) {
      return true;
    }
  }
  return false;
}

function isInsideGovernedExecutionScope(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if ((ts.isClassDeclaration(cur) || ts.isClassExpression(cur)) && hasGovernedClassDecorator(cur)) {
      return true;
    }
    if (ts.isCallExpression(cur)) {
      const callee = unwrapParenAndType(cur.expression);
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (name && ASPECT_BUILDER_CALLS.has(name)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function isBoundedStaticDimensionValue(expr: ts.Expression): boolean {
  const cur = unwrapParenAndType(expr);
  if (
    ts.isStringLiteral(cur)
    || ts.isNumericLiteral(cur)
    || ts.isNoSubstitutionTemplateLiteral(cur)
    || cur.kind === ts.SyntaxKind.TrueKeyword
    || cur.kind === ts.SyntaxKind.FalseKeyword
  ) {
    return true;
  }
  if (ts.isConditionalExpression(cur)) {
    return isBoundedStaticDimensionValue(cur.whenTrue) && isBoundedStaticDimensionValue(cur.whenFalse);
  }
  return false;
}

function collectAccessedLeafFieldNames(expr: ts.Expression, out: string[] = []): string[] {
  const cur = unwrapParenAndType(expr);
  if (ts.isIdentifier(cur)) {
    out.push(cur.text);
    return out;
  }
  if (ts.isPropertyAccessExpression(cur)) {
    out.push(cur.name.text);
    return out;
  }
  if (ts.isElementAccessExpression(cur) && ts.isStringLiteral(cur.argumentExpression)) {
    out.push(cur.argumentExpression.text);
    return out;
  }
  if (ts.isBinaryExpression(cur)) {
    collectAccessedLeafFieldNames(cur.left, out);
    collectAccessedLeafFieldNames(cur.right, out);
    return out;
  }
  if (ts.isConditionalExpression(cur)) {
    collectAccessedLeafFieldNames(cur.whenTrue, out);
    collectAccessedLeafFieldNames(cur.whenFalse, out);
    return out;
  }
  if (ts.isCallExpression(cur)) {
    for (const arg of cur.arguments) collectAccessedLeafFieldNames(arg, out);
    return out;
  }
  if (ts.isTemplateExpression(cur)) {
    for (const span of cur.templateSpans) collectAccessedLeafFieldNames(span.expression, out);
    return out;
  }
  return out;
}

function collectReturnedObjectLiterals(fn: ts.FunctionLikeDeclaration): ts.ObjectLiteralExpression[] {
  const out: ts.ObjectLiteralExpression[] = [];
  if (!fn.body) return out;
  if (!ts.isBlock(fn.body)) {
    const unwrapped = unwrapParenAndType(fn.body);
    if (ts.isObjectLiteralExpression(unwrapped)) out.push(unwrapped);
    return out;
  }
  const visitBody = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) {
      const ret = unwrapParenAndType(node.expression);
      if (ts.isObjectLiteralExpression(ret)) out.push(ret);
    }
    ts.forEachChild(node, visitBody);
  };
  ts.forEachChild(fn.body, visitBody);
  return out;
}

function isPureDeterministicExpression(node: ts.Node): boolean {
  const expr = ts.isExpression(node) ? unwrapParenAndType(node) : node;
  if (
    ts.isCallExpression(expr)
    || ts.isNewExpression(expr)
    || ts.isAwaitExpression(expr)
    || ts.isYieldExpression(expr)
    || ts.isPostfixUnaryExpression(expr)
    || ts.isTaggedTemplateExpression(expr)
    || ts.isDeleteExpression(expr)
  ) {
    return false;
  }
  if (
    ts.isPrefixUnaryExpression(expr)
    && (expr.operator === ts.SyntaxKind.PlusPlusToken || expr.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    return false;
  }
  if (
    ts.isBinaryExpression(expr)
    && expr.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
    && expr.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return false;
  }
  let pure = true;
  ts.forEachChild(expr, (child) => {
    if (!pure) return;
    if (!isPureDeterministicExpression(child)) {
      pure = false;
    }
  });
  return pure;
}

function canonicalizePureExpr(expr: ts.Expression, source: ts.SourceFile): string | null {
  const cur = unwrapParenAndType(expr);
  if (!isPureDeterministicExpression(cur)) return null;
  if (ts.isIdentifier(cur)) return `id:${cur.text}`;
  if (cur.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    return `str:${JSON.stringify(cur.text)}`;
  }
  if (ts.isNumericLiteral(cur)) return `num:${cur.text}`;
  if (cur.kind === ts.SyntaxKind.TrueKeyword) return "bool:true";
  if (cur.kind === ts.SyntaxKind.FalseKeyword) return "bool:false";
  if (cur.kind === ts.SyntaxKind.NullKeyword) return "null";
  if (ts.isPropertyAccessExpression(cur)) {
    const recv = canonicalizePureExpr(cur.expression, source);
    if (!recv) return null;
    const sep = cur.questionDotToken ? "?." : ".";
    return `${recv}${sep}${cur.name.text}`;
  }
  if (ts.isElementAccessExpression(cur)) {
    const recv = canonicalizePureExpr(cur.expression, source);
    const arg = canonicalizePureExpr(cur.argumentExpression, source);
    if (!recv || !arg) return null;
    return `${recv}[${arg}]`;
  }
  if (ts.isPrefixUnaryExpression(cur)) {
    const inner = canonicalizePureExpr(cur.operand, source);
    return inner ? `pre(${String(cur.operator)}:${inner})` : null;
  }
  if (ts.isBinaryExpression(cur)) {
    const l = canonicalizePureExpr(cur.left, source);
    const r = canonicalizePureExpr(cur.right, source);
    if (!l || !r) return null;
    return `bin(${l}|${cur.operatorToken.getText(source)}|${r})`;
  }
  return null;
}

async function isCompileTimeStaticRegexPattern(
  expr: ts.Expression,
  checker: ts.TypeChecker,
  depth = 0,
): Promise<boolean> {
  if (depth > 8) return false;
  const cur = unwrapParenAndType(expr);
  if (
    ts.isStringLiteral(cur)
    || ts.isNoSubstitutionTemplateLiteral(cur)
    || ts.isRegularExpressionLiteral(cur)
  ) {
    return true;
  }
  if (ts.isTemplateExpression(cur)) {
    for (const span of cur.templateSpans) {
      if (!(await isCompileTimeStaticRegexPattern(span.expression, checker, depth + 1))) {
        return false;
      }
    }
    return true;
  }
  if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return (
      (await isCompileTimeStaticRegexPattern(cur.left, checker, depth + 1))
      && (await isCompileTimeStaticRegexPattern(cur.right, checker, depth + 1))
    );
  }
  if (ts.isConditionalExpression(cur)) {
    return (
      (await isCompileTimeStaticRegexPattern(cur.whenTrue, checker, depth + 1))
      && (await isCompileTimeStaticRegexPattern(cur.whenFalse, checker, depth + 1))
    );
  }

  const exprType = await checker.getTypeAtLocation(cur);
  if (exprType.isStringLiteralType()) {
    return true;
  }
  if (exprType.isUnionType()) {
    const parts = await exprType.getTypes();
    if (parts.length > 0 && parts.every((part: ts.Type) => part.isStringLiteralType())) {
      return true;
    }
  }

  if (ts.isIdentifier(cur)) {
    const sym = await checker.getSymbolAtLocation(cur);
    const decl = sym ? await ts.valueDeclarationOf(sym) : undefined;
    if (
      decl
      && ts.isVariableDeclaration(decl)
      && decl.initializer
      && (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) !== 0
    ) {
      return await isCompileTimeStaticRegexPattern(decl.initializer, checker, depth + 1);
    }
  }
  return false;
}

async function extractCompileTimeStaticRegexSource(
  expr: ts.Expression,
  checker: ts.TypeChecker,
  depth = 0,
): Promise<{ readonly pattern: string; readonly flags: string } | null> {
  if (depth > 8) return null;
  const cur = unwrapParenAndType(expr);
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    return { pattern: cur.text, flags: "" };
  }
  if (ts.isRegularExpressionLiteral(cur)) {
    const lastSlash = cur.text.lastIndexOf("/");
    if (lastSlash <= 0) return null;
    return {
      pattern: cur.text.slice(1, lastSlash),
      flags: cur.text.slice(lastSlash + 1),
    };
  }
  if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = await extractCompileTimeStaticRegexSource(cur.left, checker, depth + 1);
    const right = await extractCompileTimeStaticRegexSource(cur.right, checker, depth + 1);
    if (left && right) {
      return { pattern: `${left.pattern}${right.pattern}`, flags: "" };
    }
    return null;
  }
  if (ts.isIdentifier(cur)) {
    const sym = await checker.getSymbolAtLocation(cur);
    const decl = sym ? await ts.valueDeclarationOf(sym) : undefined;
    if (
      decl
      && ts.isVariableDeclaration(decl)
      && decl.initializer
      && (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) !== 0
    ) {
      return await extractCompileTimeStaticRegexSource(decl.initializer, checker, depth + 1);
    }
  }
  return null;
}

function sourceHasGovernedBoundary(source: ts.SourceFile): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if ((ts.isClassDeclaration(n) || ts.isClassExpression(n)) && hasGovernedClassDecorator(n)) {
      found = true;
      return;
    }
    if (ts.isCallExpression(n)) {
      const callee = unwrapParenAndType(n.expression);
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (name && ASPECT_BUILDER_CALLS.has(name)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(source);
  return found;
}

function checkMetricDimensionObjectLiteral(
  obj: ts.ObjectLiteralExpression,
  taxonomy: ZModelDataTaxonomy,
  source: ts.SourceFile,
  file: string,
  docsPrefix: string,
  diagnostics: Diagnostic[],
): void {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const keyName = getPropertyNameText(prop.name);
      if (!keyName) continue;
      if (isBoundedStaticDimensionValue(prop.initializer)) continue;

      const leafFields = collectAccessedLeafFieldNames(prop.initializer);
      let zmodelClass = taxonomy.globalFields.get(keyName.toLowerCase());
      if (!zmodelClass) {
        for (const lf of leafFields) {
          const found = taxonomy.globalFields.get(lf.toLowerCase());
          if (found) {
            zmodelClass = found;
            break;
          }
        }
      }

      if (zmodelClass) {
        diagnostics.push({
          severity: "error",
          code: "metrics-unbounded-cardinality-tag",
          errorCode: "SC6025",
          docsUrl: `${docsPrefix}SC6025`,
          file,
          line: source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1,
          message: `Metric dimension "${keyName}" attaches classified ZModel field (${zmodelClass}), leaking PII/sensitive data and creating unbounded time-series cardinality.`,
          suggestion: "Remove PII/sensitive fields from metric dimensions; keep metrics strictly to bounded low-cardinality status, tier, or route templates.",
        });
        continue;
      }

      if (isHighCardinalityMetricTagKey(keyName) || leafFields.some((lf) => isHighCardinalityMetricTagKey(lf))) {
        diagnostics.push({
          severity: "error",
          code: "metrics-unbounded-cardinality-tag",
          errorCode: "SC6025",
          docsUrl: `${docsPrefix}SC6025`,
          file,
          line: source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1,
          message: `Metric dimension "${keyName}" attaches unbounded high-cardinality identifier/PII value (${prop.initializer.getText(source).slice(0, 48)}).`,
          suggestion: "Keep high-cardinality entity/request/tenant IDs in structured logs or OTel trace attributes, and restrict metric tags to bounded enums.",
        });
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      const keyName = getPropertyNameText(prop.name);
      if (!keyName) continue;
      const zmodelClass = taxonomy.globalFields.get(keyName.toLowerCase());
      if (zmodelClass || isHighCardinalityMetricTagKey(keyName)) {
        diagnostics.push({
          severity: "error",
          code: "metrics-unbounded-cardinality-tag",
          errorCode: "SC6025",
          docsUrl: `${docsPrefix}SC6025`,
          file,
          line: source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1,
          message: zmodelClass
            ? `Metric dimension "${keyName}" attaches classified ZModel field (${zmodelClass}) into metric tags.`
            : `Metric dimension "${keyName}" attaches an unbounded high-cardinality identifier/PII tag.`,
          suggestion: "Remove high-cardinality IDs and PII fields from metric dimensions; use bounded low-cardinality enum tags instead.",
        });
      }
    }
  }
}

export async function scanRoslynCorrectnessAndSecuritySemantics(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  file: string,
  rootDir: string,
  docsPrefix: string,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  let lazyTaxonomy: ZModelDataTaxonomy | undefined;
  const getTaxonomy = (): ZModelDataTaxonomy => {
    if (!lazyTaxonomy) lazyTaxonomy = loadProjectZModelTaxonomy(rootDir);
    return lazyTaxonomy;
  };
  const visitedIfChainNodes = new WeakSet<ts.IfStatement>();
  const hasGovernedBoundaryInFile = sourceHasGovernedBoundary(source);

  const visit = async (node: ts.Node): Promise<void> => {
    // 1. SC6025: Metrics unbounded cardinality & ZModel @pii tag check
    if (ts.isCallExpression(node)) {
      const callee = unwrapParenAndType(node.expression);
      const fnName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;

      if (fnName && METRICS_ASPECT_FACTORIES.has(fnName) && node.arguments.length >= 1) {
        const arg0 = unwrapParenAndType(node.arguments[0]!);
        if (ts.isObjectLiteralExpression(arg0)) {
          for (const prop of arg0.properties) {
            if (
              ts.isPropertyAssignment(prop)
              && getPropertyNameText(prop.name) === "extractDimensions"
            ) {
              const init = unwrapParenAndType(prop.initializer);
              if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
                for (const retObj of collectReturnedObjectLiterals(init)) {
                  checkMetricDimensionObjectLiteral(retObj, getTaxonomy(), source, file, docsPrefix, diagnostics);
                }
              }
            } else if (ts.isMethodDeclaration(prop) && getPropertyNameText(prop.name) === "extractDimensions") {
              for (const retObj of collectReturnedObjectLiterals(prop)) {
                checkMetricDimensionObjectLiteral(retObj, getTaxonomy(), source, file, docsPrefix, diagnostics);
              }
            }
          }
        }
      } else if ((fnName === "recordStart" || fnName === "recordMetric") && node.arguments.length >= 1) {
        const arg0 = unwrapParenAndType(node.arguments[0]!);
        if (ts.isObjectLiteralExpression(arg0)) {
          const targetPropName = fnName === "recordStart" ? "dimensions" : "tags";
          for (const prop of arg0.properties) {
            if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === targetPropName) {
              const dimInit = unwrapParenAndType(prop.initializer);
              if (ts.isObjectLiteralExpression(dimInit)) {
                checkMetricDimensionObjectLiteral(dimInit, getTaxonomy(), source, file, docsPrefix, diagnostics);
              }
            }
          }
        }
      }
    }

    // 2. SC6026: Roslyn CA2245 self-assignment, self-comparison, and duplicate if / else if branch conditions
    if (ts.isBinaryExpression(node)) {
      const opKind = node.operatorToken.kind;
      if (opKind === ts.SyntaxKind.EqualsToken) {
        const leftCanon = canonicalizePureExpr(node.left, source);
        const rightCanon = leftCanon ? canonicalizePureExpr(node.right, source) : null;
        if (leftCanon && rightCanon && leftCanon === rightCanon) {
          const exprText = node.left.getText(source);
          diagnostics.push({
            severity: "error",
            code: "source-suspicious-self-operation",
            errorCode: "SC6026",
            docsUrl: `${docsPrefix}SC6026`,
            file,
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            message: `Redundant self-assignment "${exprText} = ${exprText}" (Roslyn CA2245); verify whether a parameter or distinct field was intended.`,
            suggestion: `Assign from the intended parameter/source expression (e.g. "this.x = x") or remove the no-op assignment.`,
          });
        }
      } else if (SELF_COMPARISON_OPERATORS.has(opKind)) {
        const leftCanon = canonicalizePureExpr(node.left, source);
        const rightCanon = leftCanon ? canonicalizePureExpr(node.right, source) : null;
        if (leftCanon && rightCanon && leftCanon === rightCanon) {
          const exprText = node.left.getText(source);
          const opText = node.operatorToken.getText(source);
          const isInequality =
            opKind === ts.SyntaxKind.ExclamationEqualsEqualsToken
            || opKind === ts.SyntaxKind.ExclamationEqualsToken;
          diagnostics.push({
            severity: "error",
            code: "source-suspicious-self-operation",
            errorCode: "SC6026",
            docsUrl: `${docsPrefix}SC6026`,
            file,
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            message: `Suspicious self-comparison "${exprText} ${opText} ${exprText}" evaluates to a constant boolean (or NaN probe).`,
            suggestion: isInequality
              ? `Use Number.isNaN(${exprText}) explicitly to test for NaN, or compare against the intended peer variable.`
              : `Compare "${exprText}" against the intended peer operand instead of itself.`,
          });
        }
      }
    }

    if (ts.isIfStatement(node) && !visitedIfChainNodes.has(node)) {
      const seenConds = new Map<string, number>();
      let cursor: ts.IfStatement | undefined = node;
      while (cursor) {
        visitedIfChainNodes.add(cursor);
        const canon = canonicalizePureExpr(cursor.expression, source);
        const lineNo = source.getLineAndCharacterOfPosition(cursor.expression.getStart(source)).line + 1;
        if (canon) {
          const prevLine = seenConds.get(canon);
          if (prevLine !== undefined) {
            diagnostics.push({
              severity: "error",
              code: "source-suspicious-self-operation",
              errorCode: "SC6026",
              docsUrl: `${docsPrefix}SC6026`,
              file,
              line: lineNo,
              message: `Duplicate "else if (${cursor.expression.getText(source)})" condition matches earlier branch at line ${String(prevLine)} (Roslyn CA1508 dead branch).`,
              suggestion: "Check the intended distinct predicate or remove the unreachable duplicate branch.",
            });
          } else {
            seenConds.set(canon, lineNo);
          }
        }
        cursor =
          cursor.elseStatement && ts.isIfStatement(cursor.elseStatement)
            ? cursor.elseStatement
            : undefined;
      }
    }

    // 3. SC6027 + SC6028: Dynamic & Static RegExp ReDoS gates
    if (ts.isRegularExpressionLiteral(node) && (isInsideGovernedExecutionScope(node) || hasGovernedBoundaryInFile)) {
      const parent = node.parent;
      const isDirectRegExpCtorArg =
        parent !== undefined
        && (ts.isNewExpression(parent) || ts.isCallExpression(parent))
        && parent.arguments?.[0] === node;
      if (!isDirectRegExpCtorArg) {
        const lastSlash = node.text.lastIndexOf("/");
        const pat = lastSlash > 0 ? node.text.slice(1, lastSlash) : "";
        const flags = lastSlash > 0 ? node.text.slice(lastSlash + 1) : "";
        const finding = analyzeStaticRegexReDoS(pat, flags);
        if (finding) {
          diagnostics.push({
            severity: "error",
            code: "source-static-regex-redos",
            errorCode: "SC6028",
            docsUrl: `${docsPrefix}SC6028`,
            file,
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            message: `Compile-time regex literal ${node.text} exhibits catastrophic backtracking risk (${finding.detail}).`,
            suggestion: "Rewrite the regular expression with atomic/non-overlapping tokens and mandatory delimiters (star-height 1), or enforce a bounded maxLength check first.",
          });
        }
      }
    }

    if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
      const callee = unwrapParenAndType(node.expression);
      const isRegExpCtor =
        (ts.isIdentifier(callee) && callee.text === "RegExp")
        || (ts.isPropertyAccessExpression(callee)
          && ts.isIdentifier(callee.expression)
          && callee.expression.text === "globalThis"
          && callee.name.text === "RegExp");
      if (isRegExpCtor && (isInsideGovernedExecutionScope(node) || hasGovernedBoundaryInFile)) {
        const patternArg = node.arguments?.[0];
        if (!patternArg || !(await isCompileTimeStaticRegexPattern(patternArg, checker))) {
          if (isInsideGovernedExecutionScope(node)) {
            diagnostics.push({
              severity: "error",
              code: "source-dynamic-regex-redos",
              errorCode: "SC6027",
              docsUrl: `${docsPrefix}SC6027`,
              file,
              line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
              message: "Dynamic RegExp construction from non-constant runtime input inside a governed boundary risks catastrophic backtracking (ReDoS) and regex injection (Roslyn CA3012).",
              suggestion: "Use a compile-time static regex literal (/.../), exact string matching (.includes / .startsWith), or declarative ContractFieldRule patterns.",
            });
          }
        } else {
          const extracted = await extractCompileTimeStaticRegexSource(patternArg, checker);
          const flagsArg = node.arguments?.[1];
          const flags = flagsArg && ts.isStringLiteral(flagsArg) ? flagsArg.text : (extracted?.flags ?? "");
          if (extracted) {
            const finding = analyzeStaticRegexReDoS(extracted.pattern, flags);
            if (finding) {
              diagnostics.push({
                severity: "error",
                code: "source-static-regex-redos",
                errorCode: "SC6028",
                docsUrl: `${docsPrefix}SC6028`,
                file,
                line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
                message: `Static RegExp(${JSON.stringify(extracted.pattern)}) exhibits catastrophic backtracking risk (${finding.detail}).`,
                suggestion: "Eliminate nested quantifiers and overlapping alternations so the pattern executes in linear O(n) time.",
              });
            }
          }
        }
      }
    }

    await ts.forEachChildAsync(node, visit);
  };

  await visit(source);
  return diagnostics;
}
