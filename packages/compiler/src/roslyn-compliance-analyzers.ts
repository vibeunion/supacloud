/**
 * Roslyn & `.NET 9/10` Compliance / Security / Reliability Semantic Analyzers:
 * - `SC6022` (`source-unredacted-pii-in-log`, `Flashtrace` + `.NET Compliance.Redaction` `LOGGEN035`):
 *   Cross-checks structured logger payloads against ZModel `@pii` / `@deny` Data Taxonomy classifications,
 *   JSDoc `@pii` / `@secret` property tags, and intrinsic credential keys, blocking unredacted PII/secret
 *   exposure in `logger.*` / governed `console.*` calls with `redact_log_pii_field` QuickFix.
 * - `SC6023` (`source-swallowed-or-causeless-catch`, Roslyn `CA2200` / `CA1031`):
 *   Flags silent empty `catch {}` blocks or re-wrapped `throw new SomeError(...)` inside `catch (err)`
 *   that discard `{ cause: err }` root error provenance and fiber/AbortError cancellation propagation,
 *   with `preserve_error_cause` QuickFix.
 * - `SC6024` (`source-insecure-randomness`, Roslyn `CA5394` `DoNotUseInsecureRandomness`):
 *   Forbids `Math.random()` inside governed `@Controller`, `@Command`, `@Job`, `@Injectable`, or
 *   static `Aspect` execution paths, with `replace_insecure_random` WebCrypto CSPRNG QuickFix.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as ts from "@supacloud/db/typescript";
import type { Diagnostic, DiagnosticFix } from "./types";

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

const STRUCTURED_LOG_METHODS = new Set<string>([
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
]);

const CONSOLE_LOG_METHODS = new Set<string>([
  "debug",
  "info",
  "warn",
  "error",
  "log",
]);

const LOGGER_IDENTIFIER_RE = /(?:^|_|\$)(?:log|logger)$/i;
const LOGGER_CAMEL_SUFFIX_RE = /(?:Log|Logger|LogSink|LogPort)$/;
const LOGGER_TYPE_NAME_RE = /(?:^|\b)(?:Logger|StructuredLogger|PinoLogger|AuditLogger|LogSink|LogPort)(?:\b|<|$)/;

const REDACTION_HELPER_RE = /(?:redact|mask|anonymize|obfuscate|scrub|hash|digest|fingerprint)/i;

const INTRINSIC_SENSITIVE_FIELD_KEYS = new Set<string>([
  "password",
  "passwordhash",
  "password_hash",
  "passwd",
  "apisecret",
  "api_secret",
  "apikey",
  "api_key",
  "clientsecret",
  "client_secret",
  "privatekey",
  "private_key",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "idtoken",
  "id_token",
  "ssn",
  "taxssn",
  "tax_ssn",
  "creditcardnumber",
  "credit_card_number",
  "cvv",
]);

const STANDARD_ERROR_CONSTRUCTORS_WITH_CAUSE = new Set<string>([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
]);

export interface ZModelDataTaxonomy {
  /** Lowercased classified field names across all ZModel models -> `"@pii" | "@deny"` label. */
  readonly globalFields: ReadonlyMap<string, string>;
  /** Model name -> (fieldName -> classification label). */
  readonly fieldsByModel: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

const taxonomyCache = new Map<string, { readonly mtimeMs: number; readonly taxonomy: ZModelDataTaxonomy }>();

/**
 * Parses ZModel `@pii` (`@pii`, `/// @pii*`, `@@meta("supacloud:pii", ...)`) and `@deny` / `@password`
 * field classifications into a zero-reflection compile-time `ZModelDataTaxonomy`.
 */
export function parseZModelDataTaxonomy(zmodelSource: string): ZModelDataTaxonomy {
  const globalFields = new Map<string, string>();
  const fieldsByModel = new Map<string, Map<string, string>>();
  if (!zmodelSource.trim()) {
    return { globalFields, fieldsByModel };
  }

  const lines = zmodelSource.split(/\r?\n/);
  let currentModel: string | null = null;
  let pendingDocPii = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      pendingDocPii = false;
      continue;
    }
    const modelStart = /^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(trimmed);
    if (modelStart) {
      currentModel = modelStart[1]!;
      pendingDocPii = false;
      continue;
    }
    if (currentModel && trimmed === "}") {
      currentModel = null;
      pendingDocPii = false;
      continue;
    }
    if (trimmed.startsWith("///")) {
      if (/@(?:pii|secret|sensitive)\b/i.test(trimmed)) {
        pendingDocPii = true;
      }
      continue;
    }
    if (trimmed.startsWith("//") || trimmed.startsWith("@@")) {
      if (currentModel && trimmed.startsWith("@@deny")) {
        // e.g. @@deny("read", ...)
      }
      continue;
    }
    if (!currentModel) {
      pendingDocPii = false;
      continue;
    }

    const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+[A-Za-z_][A-Za-z0-9_?[\]]*(.*)$/.exec(trimmed);
    if (!fieldMatch) {
      pendingDocPii = false;
      continue;
    }
    const fieldName = fieldMatch[1]!;
    const attrs = fieldMatch[2] ?? "";
    const hasInlinePii = /(?:^|\s)@pii\b/.test(attrs) || /supacloud:pii/.test(attrs);
    const hasInlineDeny = /(?:^|\s)@(?:password|omit)\b/.test(attrs) || /@deny\b/.test(attrs);
    if (pendingDocPii || hasInlinePii || hasInlineDeny) {
      const label = hasInlineDeny ? `@deny (${currentModel}.${fieldName})` : `@pii (${currentModel}.${fieldName})`;
      let bucket = fieldsByModel.get(currentModel);
      if (!bucket) {
        bucket = new Map<string, string>();
        fieldsByModel.set(currentModel, bucket);
      }
      bucket.set(fieldName, label);
      globalFields.set(fieldName.toLowerCase(), label);
    }
    pendingDocPii = false;
  }

  return { globalFields, fieldsByModel };
}

export function loadProjectZModelTaxonomy(rootDir: string): ZModelDataTaxonomy {
  const candidates = [
    resolve(rootDir, "schema.zmodel"),
    resolve(rootDir, "zenstack", "schema.zmodel"),
    resolve(rootDir, "prisma", "schema.zmodel"),
    resolve(dirname(rootDir), "schema.zmodel"),
    resolve(dirname(rootDir), "zenstack", "schema.zmodel"),
    resolve(dirname(rootDir), "prisma", "schema.zmodel"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const mtimeMs = statSync(candidate).mtimeMs;
      const cached = taxonomyCache.get(candidate);
      if (cached && cached.mtimeMs === mtimeMs) {
        return cached.taxonomy;
      }
      const raw = readFileSync(candidate, "utf8");
      const taxonomy = parseZModelDataTaxonomy(raw);
      taxonomyCache.set(candidate, { mtimeMs, taxonomy });
      return taxonomy;
    } catch {
      // Ignore unreadable optional ZModel during isolated file scans.
    }
  }
  return { globalFields: new Map(), fieldsByModel: new Map() };
}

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

function hasGovernedClassDecorator(cls: ts.ClassDeclaration): boolean {
  for (const dec of getDecoratorsOf(cls)) {
    const name = decoratorNameOf(dec);
    if (name && GOVERNED_CLASS_DECORATORS.has(name)) return true;
  }
  return false;
}

function isRedactedValueExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    const text = unwrapped.text.trim();
    return (
      text === "[REDACTED]"
      || text === "***"
      || text === "****"
      || text.startsWith("[REDACTED")
      || text.includes("***")
    );
  }
  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapExpr(unwrapped.expression);
    const fnName = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : "";
    if (REDACTION_HELPER_RE.test(fnName)) return true;
  }
  return false;
}

function hasSensitiveJsDocTag(decl: ts.Declaration | undefined): string | undefined {
  if (!decl) return undefined;
  for (const tag of ts.getJSDocTags(decl)) {
    const name = tag.tagName.text.toLowerCase();
    if (name === "pii" || name === "secret" || name === "sensitive" || name === "deny") {
      return `@${name}`;
    }
  }
  return undefined;
}

function classifyFieldSensitivity(
  fieldName: string,
  taxonomy: ZModelDataTaxonomy,
  ownerTypeName?: string,
  propDecl?: ts.Declaration,
): string | undefined {
  const jsDoc = hasSensitiveJsDocTag(propDecl);
  if (jsDoc) return `${jsDoc} (${fieldName})`;

  if (ownerTypeName) {
    const exactModel = taxonomy.fieldsByModel.get(ownerTypeName);
    const fromModel = exactModel?.get(fieldName);
    if (fromModel) return fromModel;
  }

  const lower = fieldName.toLowerCase();
  if (INTRINSIC_SENSITIVE_FIELD_KEYS.has(lower)) {
    return `credential/PII field "${fieldName}"`;
  }
  const fromGlobalZModel = taxonomy.globalFields.get(lower);
  if (fromGlobalZModel) {
    return fromGlobalZModel;
  }
  return undefined;
}

function receiverLeafName(receiver: ts.Expression): string {
  const cur = unwrapExpr(receiver);
  if (ts.isIdentifier(cur)) return cur.text;
  if (ts.isPropertyAccessExpression(cur)) return cur.name.text;
  return "";
}

async function matchLoggerContextArgs(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
  insideGovernedScope: boolean,
): Promise<{ readonly loggerLabel: string; readonly contextArgs: readonly ts.Expression[] } | undefined> {
  const callee = unwrapExpr(call.expression);
  if (!ts.isPropertyAccessExpression(callee) || call.arguments.length === 0) return undefined;
  const method = callee.name.text;
  const receiver = unwrapExpr(callee.expression);

  if (ts.isIdentifier(receiver) && receiver.text === "console") {
    if (!insideGovernedScope || !CONSOLE_LOG_METHODS.has(method)) return undefined;
    const contextArgs = call.arguments
      .slice(1)
      .filter((a): a is ts.Expression => !ts.isSpreadElement(a));
    return contextArgs.length > 0 ? { loggerLabel: `console.${method}`, contextArgs } : undefined;
  }

  if (!STRUCTURED_LOG_METHODS.has(method)) return undefined;
  const leaf = receiverLeafName(receiver);
  let isLogger = LOGGER_IDENTIFIER_RE.test(leaf) || LOGGER_CAMEL_SUFFIX_RE.test(leaf);
  if (!isLogger) {
    const recvType = await checker.getTypeAtLocation(receiver);
    const typeName = await checker.typeToString(recvType);
    if (LOGGER_TYPE_NAME_RE.test(typeName)) {
      isLogger = true;
    }
  }
  if (!isLogger) return undefined;

  const arg0 = call.arguments[0];
  if (!arg0 || ts.isSpreadElement(arg0)) return undefined;
  const unwrapped0 = unwrapExpr(arg0);
  // Pino-style `logger.info({ ...meta }, "Static template")` vs `logger.info("Static template", { ...meta })`
  if (
    !ts.isStringLiteral(unwrapped0)
    && !ts.isNoSubstitutionTemplateLiteral(unwrapped0)
    && !ts.isTemplateExpression(unwrapped0)
  ) {
    const contextArgs = [arg0, ...call.arguments.slice(2)].filter(
      (a): a is ts.Expression => !ts.isSpreadElement(a),
    );
    return { loggerLabel: `${receiver.getText(call.getSourceFile())}.${method}`, contextArgs };
  }
  const contextArgs = call.arguments
    .slice(1)
    .filter((a): a is ts.Expression => !ts.isSpreadElement(a));
  return contextArgs.length > 0
    ? { loggerLabel: `${receiver.getText(call.getSourceFile())}.${method}`, contextArgs }
    : undefined;
}

async function detectUnredactedTypeProperties(
  expr: ts.Expression,
  checker: ts.TypeChecker,
  taxonomy: ZModelDataTaxonomy,
): Promise<readonly string[]> {
  const unwrapped = unwrapExpr(expr);
  if (
    ts.isStringLiteral(unwrapped)
    || ts.isNumericLiteral(unwrapped)
    || ts.isNoSubstitutionTemplateLiteral(unwrapped)
    || unwrapped.kind === ts.SyntaxKind.TrueKeyword
    || unwrapped.kind === ts.SyntaxKind.FalseKeyword
    || unwrapped.kind === ts.SyntaxKind.NullKeyword
    || unwrapped.kind === ts.SyntaxKind.UndefinedKeyword
    || isRedactedValueExpression(unwrapped)
  ) {
    return [];
  }

  const exprType = await checker.getTypeAtLocation(unwrapped);
  if ((exprType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Primitive)) !== 0) {
    return [];
  }
  // Skip Error instances (standard error logging `{ err }`)
  const sym = await exprType.getSymbol();
  const symName = sym?.name ?? "";
  if (symName === "Error" || symName.endsWith("Error")) return [];

  const props = await checker.getPropertiesOfType(exprType);
  if (props.length === 0 || props.length > 64) return [];

  const hits: string[] = [];
  const modelScopedOnly = taxonomy.fieldsByModel.has(symName);
  for (const prop of props) {
    const decl = await ts.valueDeclarationOf(prop);
    if (decl && (ts.isMethodDeclaration(decl) || ts.isMethodSignatureDeclaration(decl))) continue;
    const jsDoc = hasSensitiveJsDocTag(decl);
    if (jsDoc) {
      hits.push(`${prop.name} (${jsDoc})`);
      continue;
    }
    if (INTRINSIC_SENSITIVE_FIELD_KEYS.has(prop.name.toLowerCase())) {
      hits.push(`${prop.name} (credential/PII)`);
      continue;
    }
    if (modelScopedOnly) {
      const modelHit = taxonomy.fieldsByModel.get(symName)?.get(prop.name);
      if (modelHit) hits.push(`${prop.name} (${modelHit})`);
    } else {
      const globalHit = taxonomy.globalFields.get(prop.name.toLowerCase());
      if (globalHit) hits.push(`${prop.name} (${globalHit})`);
    }
  }
  return hits;
}

function exprReferencesIdentifier(root: ts.Node, identName: string): boolean {
  let found = false;
  const check = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === identName) {
      found = true;
      return;
    }
    ts.forEachChild(n, check);
  };
  check(root);
  return found;
}

function objectLiteralHasCauseProperty(obj: ts.ObjectLiteralExpression): boolean {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : "";
      if (key === "cause") return true;
    }
  }
  return false;
}

async function typeAcceptsCauseProperty(type: ts.Type | undefined): Promise<boolean> {
  if (!type) return false;
  if (await type.getProperty("cause")) return true;
  if (type.isUnionType()) {
    for (const branch of await type.getTypes()) {
      if ((branch.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0) continue;
      if (await typeAcceptsCauseProperty(branch)) return true;
    }
  }
  return false;
}

async function resolveCauseFixModeForNewError(
  newExpr: ts.NewExpression,
  checker: ts.TypeChecker,
): Promise<"append-cause-arg" | "inject-cause-prop" | undefined> {
  const args = newExpr.arguments;
  if (!args) return undefined;
  const ctorIdent = ts.isIdentifier(newExpr.expression)
    ? newExpr.expression.text
    : ts.isPropertyAccessExpression(newExpr.expression)
      ? newExpr.expression.name.text
      : "";

  if (args.length === 1 && STANDARD_ERROR_CONSTRUCTORS_WITH_CAUSE.has(ctorIdent)) {
    return "append-cause-arg";
  }

  const trailingObj = args.length >= 1 ? unwrapExpr(args[args.length - 1]!) : undefined;
  const canInjectIntoTrailingObj = Boolean(
    trailingObj && ts.isObjectLiteralExpression(trailingObj) && !objectLiteralHasCauseProperty(trailingObj),
  );
  if (canInjectIntoTrailingObj && trailingObj && ts.isObjectLiteralExpression(trailingObj)) {
    const lastArgType = await checker.getContextualType(trailingObj);
    if (await typeAcceptsCauseProperty(lastArgType)) {
      return "inject-cause-prop";
    }
  }

  const ctorType = await checker.getTypeAtLocation(newExpr.expression);
  const constructSigs = await checker.getSignaturesOfType(ctorType, ts.SignatureKind.Construct);
  for (const sig of constructSigs) {
    const params = await sig.getParameters();
    if (canInjectIntoTrailingObj && args.length >= 1 && params.length >= args.length) {
      const currentParam = params[args.length - 1];
      if (currentParam) {
        const curType = await checker.getTypeOfSymbolAtLocation(currentParam, newExpr);
        if (await typeAcceptsCauseProperty(curType)) {
          return "inject-cause-prop";
        }
      }
    }
    if (params.length > args.length) {
      const nextParam = params[args.length];
      if (!nextParam) continue;
      const pType = await checker.getTypeOfSymbolAtLocation(nextParam, newExpr);
      if (await typeAcceptsCauseProperty(pType)) {
        return "append-cause-arg";
      }
    }
  }
  return undefined;
}

function findEnclosingMathRandomTokenChain(call: ts.CallExpression): ts.Expression {
  // Recognizes `Math.random().toString(36).slice(2, 10)` or `Math.random().toString(16).substring(2)`
  const p1 = call.parent;
  if (
    p1
    && ts.isPropertyAccessExpression(p1)
    && p1.name.text === "toString"
    && p1.parent
    && ts.isCallExpression(p1.parent)
  ) {
    const toStringCall = p1.parent;
    const radixArg = toStringCall.arguments[0];
    if (radixArg && ts.isNumericLiteral(radixArg) && (radixArg.text === "36" || radixArg.text === "16")) {
      const p2 = toStringCall.parent;
      if (
        p2
        && ts.isPropertyAccessExpression(p2)
        && (p2.name.text === "slice" || p2.name.text === "substring")
        && p2.parent
        && ts.isCallExpression(p2.parent)
      ) {
        return p2.parent;
      }
      return toStringCall;
    }
  }
  return call;
}

export async function scanRoslynComplianceAndReliabilitySemantics(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  file: string,
  rootDir: string,
  docsPrefix: string,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const taxonomy = loadProjectZModelTaxonomy(rootDir);
  const lineOf = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  const pushDiag = (
    code:
      | "source-unredacted-pii-in-log"
      | "source-swallowed-or-causeless-catch"
      | "source-insecure-randomness",
    errorCode: "SC6022" | "SC6023" | "SC6024",
    node: ts.Node,
    message: string,
    suggestion: string,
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
      suggestion,
      ...(fix ? { fix } : {}),
    });
  };

  interface ComplianceWalkContext {
    readonly insideGovernedScope: boolean;
  }

  const inspectLoggerPiiForSC6022 = async (
    call: ts.CallExpression,
    insideGovernedScope: boolean,
  ): Promise<void> => {
    const matched = await matchLoggerContextArgs(call, checker, insideGovernedScope);
    if (!matched) return;

    for (const arg of matched.contextArgs) {
      const unwrappedArg = unwrapExpr(arg);
      if (ts.isObjectLiteralExpression(unwrappedArg)) {
        for (const prop of unwrappedArg.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const propKey = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
              ? prop.name.text
              : "";
            if (!propKey || isRedactedValueExpression(prop.initializer)) continue;

            // Check direct key classification OR accessed source property classification (`user.ssn`)
            let ownerModelName: string | undefined;
            let propDecl: ts.Declaration | undefined;
            let sourcePropName: string | undefined;
            const initUnwrapped = unwrapExpr(prop.initializer);
            if (ts.isPropertyAccessExpression(initUnwrapped)) {
              sourcePropName = initUnwrapped.name.text;
              const recvType = await checker.getTypeAtLocation(initUnwrapped.expression);
              ownerModelName = (await recvType.getSymbol())?.name;
              const propSym = await checker.getSymbolAtLocation(initUnwrapped.name);
              propDecl = propSym ? await ts.valueDeclarationOf(propSym) : undefined;
            }

            const directClass =
              classifyFieldSensitivity(propKey, taxonomy, ownerModelName, propDecl)
              ?? (sourcePropName
                ? classifyFieldSensitivity(sourcePropName, taxonomy, ownerModelName, propDecl)
                : undefined);

            if (directClass) {
              pushDiag(
                "source-unredacted-pii-in-log",
                "SC6022",
                prop,
                `Structured logging call "${matched.loggerLabel}(...)" logs classified sensitive field "${propKey}" (${directClass}) without redaction (.NET Compliance.Redaction LOGGEN035).`,
                `Mask or redact "${propKey}" before logging (e.g. generated pii.ts redactor, .logdef logProperties, or "[REDACTED]").`,
                {
                  type: "redact_log_pii_field",
                  targetFile: file,
                  line: lineOf(prop),
                  propertyName: propKey,
                },
              );
              continue;
            }

            // Nested whole-record property `{ customer: userRecord }`
            const nestedHits = await detectUnredactedTypeProperties(prop.initializer, checker, taxonomy);
            if (nestedHits.length > 0) {
              pushDiag(
                "source-unredacted-pii-in-log",
                "SC6022",
                prop,
                `Structured logging call "${matched.loggerLabel}(...)" attaches object "${propKey}" containing unredacted sensitive properties [${nestedHits.join(", ")}] (.NET LOGGEN035).`,
                `Log only non-sensitive scalar fields, pass "${propKey}" through a compiled pii.ts redactor, or declare a .logdef event with logProperties.`,
              );
            }
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            if (!ts.isIdentifier(prop.name)) continue;
            const propIdent = prop.name;
            const propKey = propIdent.text;
            const sym = await checker.getShorthandAssignmentValueSymbol(prop);
            const decl = sym ? await ts.valueDeclarationOf(sym) : undefined;
            const directClass = classifyFieldSensitivity(propKey, taxonomy, undefined, decl);
            if (directClass) {
              pushDiag(
                "source-unredacted-pii-in-log",
                "SC6022",
                prop,
                `Structured logging call "${matched.loggerLabel}(...)" logs classified sensitive shorthand field "${propKey}" (${directClass}) without redaction (.NET Compliance.Redaction LOGGEN035).`,
                `Redact "${propKey}" before logging or apply the redact_log_pii_field QuickFix.`,
                {
                  type: "redact_log_pii_field",
                  targetFile: file,
                  line: lineOf(prop),
                  propertyName: propKey,
                },
              );
              continue;
            }

            const nestedHits = await detectUnredactedTypeProperties(propIdent, checker, taxonomy);
            if (nestedHits.length > 0) {
              pushDiag(
                "source-unredacted-pii-in-log",
                "SC6022",
                prop,
                `Structured logging call "${matched.loggerLabel}(...)" attaches record "${propKey}" containing unredacted sensitive properties [${nestedHits.join(", ")}] (.NET LOGGEN035).`,
                `Project only non-sensitive fields, sanitize via generated pii.ts, or use .logdef logProperties.`,
              );
            }
          }
        }
      } else {
        const wholeObjectHits = await detectUnredactedTypeProperties(unwrappedArg, checker, taxonomy);
        if (wholeObjectHits.length > 0) {
          pushDiag(
            "source-unredacted-pii-in-log",
            "SC6022",
            unwrappedArg,
            `Structured logging call "${matched.loggerLabel}(...)" logs record "${unwrappedArg.getText(source)}" containing unredacted sensitive properties [${wholeObjectHits.join(", ")}] (.NET LOGGEN035).`,
            `Project non-sensitive fields explicitly, sanitize with generated pii.ts, or use .logdef logProperties.`,
          );
        }
      }
    }
  };

  const inspectCatchClauseForSC6023 = async (catchClause: ts.CatchClause): Promise<void> => {
    const stmts = catchClause.block.statements;
    if (stmts.length === 0) {
      pushDiag(
        "source-swallowed-or-causeless-catch",
        "SC6023",
        catchClause,
        `Empty "catch" block inside governed operation/service silently swallows exceptions and AbortError cancellation signals (Roslyn CA1031 / CA2200).`,
        `Rethrow cancellation errors (if (isCancellationError(err)) throw err;) and handle or wrap domain failures with "{ cause: err }".`,
      );
      return;
    }

    const catchVar = catchClause.variableDeclaration?.name;
    const catchVarName = catchVar && ts.isIdentifier(catchVar) ? catchVar.text : undefined;
    if (!catchVarName) return;

    const scanCatchStatements = async (node: ts.Node): Promise<void> => {
      // Do not descend into nested functions or nested catch blocks
      if (
        node !== catchClause.block
        && (ts.isFunctionLike(node) || ts.isCatchClause(node) || ts.isClassDeclaration(node))
      ) {
        return;
      }
      if (ts.isThrowStatement(node) && node.expression) {
        const thrown = unwrapExpr(node.expression);
        if (ts.isNewExpression(thrown) && !exprReferencesIdentifier(thrown, catchVarName)) {
          const fixMode = await resolveCauseFixModeForNewError(thrown, checker);
          const fix: DiagnosticFix | undefined = fixMode
            ? {
                type: "preserve_error_cause",
                targetFile: file,
                line: lineOf(thrown),
                newExprText: thrown.getText(source),
                catchVarName,
                mode: fixMode,
              }
            : undefined;
          pushDiag(
            "source-swallowed-or-causeless-catch",
            "SC6023",
            node,
            `Re-thrown error "${thrown.getText(source)}" inside "catch (${catchVarName})" discards original "${catchVarName}" root cause and stack trace (Roslyn CA2200).`,
            `Preserve error provenance by attaching "{ cause: ${catchVarName} }" (and propagate AbortError cancellation via isCancellationError(${catchVarName})).`,
            fix,
          );
        }
      }
      await ts.forEachChildAsync(node, scanCatchStatements);
    };

    await scanCatchStatements(catchClause.block);
  };

  const walk = async (node: ts.Node, ctx: ComplianceWalkContext): Promise<void> => {
    let nextCtx = ctx;

    if (ts.isClassDeclaration(node)) {
      nextCtx = {
        insideGovernedScope: ctx.insideGovernedScope || hasGovernedClassDecorator(node),
      };
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      const calleeName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (ASPECT_BUILDER_CALLS.has(calleeName)) {
        nextCtx = { insideGovernedScope: true };
      }
    }

    if (ts.isCallExpression(node)) {
      // 1. SC6022: Unredacted ZModel @pii / @deny or credential fields in structured logs
      await inspectLoggerPiiForSC6022(node, nextCtx.insideGovernedScope);

      // 2. SC6024 (Roslyn CA5394): Math.random() inside governed @Controller/@Command/@Job/@Injectable/Aspect
      if (nextCtx.insideGovernedScope) {
        const callee = unwrapExpr(node.expression);
        if (
          ts.isPropertyAccessExpression(callee)
          && callee.name.text === "random"
          && ts.isIdentifier(callee.expression)
          && callee.expression.text === "Math"
          && node.arguments.length === 0
        ) {
          const chainExpr = findEnclosingMathRandomTokenChain(node);
          const isStringTokenChain = chainExpr !== node;
          const matchedText = chainExpr.getText(source);
          const replacementText = isStringTokenChain
            ? "crypto.randomUUID()"
            : "(crypto.getRandomValues(new Uint32Array(1))[0]! / 4294967296)";
          pushDiag(
            "source-insecure-randomness",
            "SC6024",
            chainExpr,
            `Insecure PRNG "Math.random()" is forbidden inside governed handlers, commands, jobs, services, and aspects (Roslyn CA5394).`,
            isStringTokenChain
              ? `Replace "${matchedText}" with WebCrypto CSPRNG "crypto.randomUUID()".`
              : `Replace "Math.random()" with WebCrypto CSPRNG "crypto.getRandomValues(...)" (or apply the replace_insecure_random QuickFix).`,
            {
              type: "replace_insecure_random",
              targetFile: file,
              line: lineOf(chainExpr),
              matchedText,
              replacementText,
            },
          );
        }
      }
    }

    if (ts.isCatchClause(node) && nextCtx.insideGovernedScope) {
      await inspectCatchClauseForSC6023(node);
    }

    await ts.forEachChildAsync(node, (child) => walk(child, nextCtx));
  };

  await walk(source, { insideGovernedScope: false });
  return diagnostics;
}
