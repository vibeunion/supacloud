/**
 * Roslyn `NetAnalyzers` (`CA1849`, `CA1068`, `CA2254`) compile-time semantic analyzers:
 * - `SC6019` (`source-sync-io-in-async-handler`, Roslyn `CA1849`):
 *   Forbids synchronous event-loop-blocking I/O, process, crypto, or zlib `*Sync(...)` calls
 *   inside `async` functions/methods, `@Controller` route handlers, `@Command.execute`, `@Job.run`,
 *   or static aspect callbacks, with `replace_sync_io_call` QuickFix for `fs.*Sync` / `readFileSync` calls.
 * - `SC6020` (`source-missing-abort-signal-parameter`, Roslyn `CA1068`):
 *   Detects `@Injectable()` service/repository `async` public methods invoking `fetch(...)` or
 *   `AbortSignal`-accepting async I/O without exposing `AbortSignal` or `{ signal?: AbortSignal }`
 *   in their own signature, with `add_abort_signal_parameter` QuickFix.
 * - `SC6021` (`source-dynamic-log-template`, Roslyn `CA2254`):
 *   Forbids template-literal `${...}` interpolation or runtime string `+` concatenation as the
 *   message template argument of structured logger methods (`logger.info`, `this.log.warn`, etc.).
 */
import * as ts from "@supacloud/db/typescript";
import type { Diagnostic, DiagnosticFix } from "./types";

const ROUTE_DECORATORS = new Set<string>([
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

const BOUNDARY_ENTRY_METHODS = new Set<string>(["execute", "run", "handle"]);

const LIFECYCLE_HOOK_METHODS = new Set<string>([
  "onInit",
  "onDestroy",
  "ngOnInit",
  "ngOnDestroy",
]);

const ASPECT_BUILDER_FUNCTIONS = new Set<string>([
  "defineStaticAspect",
  "defineBoundaryAdvice",
  "defineInjectableAspect",
  "defineStaticAspectFactory",
  "defineInjectableAspectFactory",
]);

const FS_SYNC_TO_ASYNC_PROMISE_METHOD: Readonly<Record<string, string>> = {
  readFileSync: "readFile",
  writeFileSync: "writeFile",
  appendFileSync: "appendFile",
  readdirSync: "readdir",
  statSync: "stat",
  lstatSync: "lstat",
  realpathSync: "realpath",
  mkdirSync: "mkdir",
  rmSync: "rm",
  unlinkSync: "unlink",
  copyFileSync: "copyFile",
  renameSync: "rename",
  accessSync: "access",
};

const BLOCKING_SYNC_CALL_CATALOG: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    Object.entries(FS_SYNC_TO_ASYNC_PROMISE_METHOD).map(([syncName, asyncName]) => [
      syncName,
      `node:fs/promises "${asyncName}(...)"`,
    ]),
  ),
  execSync: 'non-blocking async process spawning ("Bun.spawn" or promisified "execFile")',
  execFileSync: 'non-blocking async process spawning ("Bun.spawn" or promisified "execFile")',
  spawnSync: 'non-blocking async process spawning ("Bun.spawn")',
  pbkdf2Sync: 'async WebCrypto / "node:crypto" promisified "pbkdf2"',
  scryptSync: 'async "node:crypto" promisified "scrypt"',
  generateKeyPairSync: 'async WebCrypto "crypto.subtle.generateKey" or promisified "generateKeyPair"',
  gzipSync: 'async "node:zlib" promisified "gzip" or CompressionStream',
  gunzipSync: 'async "node:zlib" promisified "gunzip" or DecompressionStream',
  brotliCompressSync: 'async "node:zlib" promisified "brotliCompress"',
  brotliDecompressSync: 'async "node:zlib" promisified "brotliDecompress"',
  deflateSync: 'async "node:zlib" promisified "deflate"',
  inflateSync: 'async "node:zlib" promisified "inflate"',
};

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

function hasModifierKind(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return node.modifiers?.some((m) => m.kind === kind) ?? false;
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

async function typeIncludesAbortSignal(type: ts.Type): Promise<boolean> {
  if (!type || (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return false;
  }
  if (type.isUnionType()) {
    for (const branch of await type.getTypes()) {
      if (await typeIncludesAbortSignal(branch)) return true;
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

async function typeExposesAbortSignalProperty(
  type: ts.Type,
  checker: ts.TypeChecker,
  loc: ts.Node,
): Promise<boolean> {
  if (!type || (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return false;
  }
  if (type.isUnionType()) {
    for (const branch of await type.getTypes()) {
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

async function signatureExposesAbortSignal(
  fn: ts.FunctionLikeDeclaration,
  checker: ts.TypeChecker,
): Promise<boolean> {
  for (const param of fn.parameters) {
    const pType = await checker.getTypeAtLocation(param);
    if (await typeIncludesAbortSignal(pType)) return true;
    if (await typeExposesAbortSignalProperty(pType, checker, param)) return true;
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

async function callAlreadyPassesSignal(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
): Promise<boolean> {
  for (const arg of call.arguments) {
    if (ts.isSpreadElement(arg)) return true;
    const unwrapped = unwrapExpr(arg);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      if (objectLiteralHasSignalProperty(unwrapped)) return true;
      continue;
    }
    const argType = await checker.getTypeAtLocation(unwrapped);
    if (await typeIncludesAbortSignal(argType)) return true;
    if (
      !ts.isStringLiteral(unwrapped)
      && !ts.isNoSubstitutionTemplateLiteral(unwrapped)
      && !ts.isNumericLiteral(unwrapped)
      && (await typeExposesAbortSignalProperty(argType, checker, unwrapped))
    ) {
      return true;
    }
  }
  return false;
}

async function callAcceptsAbortSignalWithoutPassingOne(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
): Promise<string | undefined> {
  if (await callAlreadyPassesSignal(call, checker)) return undefined;
  if (isGlobalFetchCall(call)) return "fetch";

  const callee = unwrapExpr(call.expression);
  const leaf = ts.isPropertyAccessExpression(callee)
    ? callee.name.text
    : ts.isIdentifier(callee)
      ? callee.text
      : "";
  if (leaf === "abort" || leaf === "addEventListener" || leaf === "removeEventListener" || leaf === "throwIfAborted") {
    return undefined;
  }

  const sig = await checker.getResolvedSignature(call);
  const params = (await sig?.getParameters()) ?? [];
  for (const param of params) {
    const pType = await checker.getTypeOfSymbolAtLocation(param, call);
    if ((await typeIncludesAbortSignal(pType)) || (await typeExposesAbortSignalProperty(pType, checker, call))) {
      return call.expression.getText(call.getSourceFile());
    }
  }
  return undefined;
}

function isPureStaticStringConcat(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return true;
  }
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isPureStaticStringConcat(unwrapped.left) && isPureStaticStringConcat(unwrapped.right);
  }
  return false;
}

async function isDynamicStringMessageTemplate(
  expr: ts.Expression,
  checker: ts.TypeChecker,
): Promise<boolean> {
  const unwrapped = unwrapExpr(expr);
  if (ts.isTemplateExpression(unwrapped)) {
    return unwrapped.templateSpans.length > 0;
  }
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    if (isPureStaticStringConcat(unwrapped)) return false;
    const exprType = await checker.getTypeAtLocation(unwrapped);
    if ((exprType.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral)) !== 0) {
      return true;
    }
    const leftUnwrapped = unwrapExpr(unwrapped.left);
    const rightUnwrapped = unwrapExpr(unwrapped.right);
    return (
      ts.isStringLiteral(leftUnwrapped)
      || ts.isTemplateExpression(leftUnwrapped)
      || ts.isNoSubstitutionTemplateLiteral(leftUnwrapped)
      || ts.isStringLiteral(rightUnwrapped)
      || ts.isTemplateExpression(rightUnwrapped)
      || ts.isNoSubstitutionTemplateLiteral(rightUnwrapped)
    );
  }
  return false;
}

function receiverLeafName(receiver: ts.Expression): string {
  const cur = unwrapExpr(receiver);
  if (ts.isIdentifier(cur)) return cur.text;
  if (ts.isPropertyAccessExpression(cur)) return cur.name.text;
  return "";
}

async function isStructuredLoggerCall(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
  insideGovernedClass: boolean,
): Promise<{ readonly loggerLabel: string; readonly templateArg: ts.Expression } | undefined> {
  const callee = unwrapExpr(call.expression);
  if (!ts.isPropertyAccessExpression(callee) || call.arguments.length === 0) return undefined;
  const method = callee.name.text;
  const receiver = unwrapExpr(callee.expression);

  if (ts.isIdentifier(receiver) && receiver.text === "console") {
    if (!insideGovernedClass || !CONSOLE_LOG_METHODS.has(method)) return undefined;
    const firstArg = call.arguments[0];
    if (!firstArg || ts.isSpreadElement(firstArg)) return undefined;
    return { loggerLabel: `console.${method}`, templateArg: firstArg };
  }

  if (!STRUCTURED_LOG_METHODS.has(method)) return undefined;
  const leaf = receiverLeafName(receiver);
  let isLoggerReceiver = LOGGER_IDENTIFIER_RE.test(leaf) || LOGGER_CAMEL_SUFFIX_RE.test(leaf);
  if (!isLoggerReceiver) {
    const recvType = await checker.getTypeAtLocation(receiver);
    const typeName = await checker.typeToString(recvType);
    if (LOGGER_TYPE_NAME_RE.test(typeName)) {
      isLoggerReceiver = true;
    }
  }
  if (!isLoggerReceiver) return undefined;

  const arg0 = call.arguments[0];
  if (!arg0 || ts.isSpreadElement(arg0)) return undefined;
  const unwrappedArg0 = unwrapExpr(arg0);
  if (ts.isObjectLiteralExpression(unwrappedArg0) && call.arguments[1] && !ts.isSpreadElement(call.arguments[1])) {
    return {
      loggerLabel: `${receiver.getText(call.getSourceFile())}.${method}`,
      templateArg: call.arguments[1],
    };
  }
  return {
    loggerLabel: `${receiver.getText(call.getSourceFile())}.${method}`,
    templateArg: arg0,
  };
}

export async function scanRoslynAsyncAndLoggingSemantics(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  file: string,
  docsPrefix: string,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const lineOf = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  // Map local fs imports so SC6019 only flags true node:fs / fs / child_process / crypto / zlib sync calls
  const fsNamespaceIdentifiers = new Set<string>();
  const directSyncImportModules = new Map<string, string>();
  const SYNC_IO_MODULES = new Set([
    "fs",
    "node:fs",
    "child_process",
    "node:child_process",
    "crypto",
    "node:crypto",
    "zlib",
    "node:zlib",
  ]);

  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.importClause) continue;
    const modSpec = stmt.moduleSpecifier.text;
    if (!SYNC_IO_MODULES.has(modSpec)) continue;
    const isNodeFs = modSpec === "fs" || modSpec === "node:fs";
    if (stmt.importClause.name && isNodeFs) {
      fsNamespaceIdentifiers.add(stmt.importClause.name.text);
    }
    const bindings = stmt.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings) && isNodeFs) {
      fsNamespaceIdentifiers.add(bindings.name.text);
    } else if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = el.propertyName ? el.propertyName.text : el.name.text;
        if (Object.hasOwn(BLOCKING_SYNC_CALL_CATALOG, imported)) {
          directSyncImportModules.set(el.name.text, imported);
        }
      }
    }
  }

  const pushDiag = (
    code:
      | "source-sync-io-in-async-handler"
      | "source-missing-abort-signal-parameter"
      | "source-dynamic-log-template",
    errorCode: "SC6019" | "SC6020" | "SC6021",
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

  interface WalkContext {
    readonly inHotAsyncOrBoundary: boolean;
    readonly inAsyncFunctionBody: boolean;
    readonly insideGovernedClass: boolean;
  }

  const inspectInjectableClassForSC6020 = async (cls: ts.ClassDeclaration): Promise<void> => {
    if (!cls.name) return;
    if (
      !hasDecoratorNamed(cls, "Injectable")
      || hasDecoratorNamed(cls, "Controller")
      || hasDecoratorNamed(cls, "Command")
      || hasDecoratorNamed(cls, "Job")
    ) {
      return;
    }

    for (const member of cls.members) {
      if (!ts.isMethodDeclaration(member) || !member.body || !member.name) continue;
      if (ts.isPrivateIdentifier(member.name)) continue;
      if (
        hasModifierKind(member, ts.SyntaxKind.PrivateKeyword)
        || hasModifierKind(member, ts.SyntaxKind.ProtectedKeyword)
        || hasModifierKind(member, ts.SyntaxKind.StaticKeyword)
        || !hasModifierKind(member, ts.SyntaxKind.AsyncKeyword)
      ) {
        continue;
      }
      const methodName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
        ? member.name.text
        : "";
      if (!methodName || LIFECYCLE_HOOK_METHODS.has(methodName)) continue;
      if (await signatureExposesAbortSignal(member, checker)) continue;

      let firstUncancelledCallee: string | undefined;
      const scanBody = async (n: ts.Node): Promise<void> => {
        if (firstUncancelledCallee !== undefined) return;
        if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isClassDeclaration(n)) {
          return;
        }
        if (ts.isCallExpression(n)) {
          const hit = await callAcceptsAbortSignalWithoutPassingOne(n, checker);
          if (hit) {
            firstUncancelledCallee = hit;
            return;
          }
        }
        await ts.forEachChildAsync(n, scanBody);
      };
      await scanBody(member.body);

      if (firstUncancelledCallee !== undefined) {
        pushDiag(
          "source-missing-abort-signal-parameter",
          "SC6020",
          member.name,
          `@Injectable method "${cls.name.text}.${methodName}" invokes cancellable async I/O ("${firstUncancelledCallee}(...)") without exposing an AbortSignal or { signal?: AbortSignal } parameter (Roslyn CA1068).`,
          `Append "options?: { readonly signal?: AbortSignal }" to "${cls.name.text}.${methodName}" and forward options?.signal into "${firstUncancelledCallee}(...)".`,
          {
            type: "add_abort_signal_parameter",
            targetFile: file,
            className: cls.name.text,
            methodName,
          },
        );
      }
    }
  };

  const walk = async (node: ts.Node, ctx: WalkContext): Promise<void> => {
    let nextCtx = ctx;

    if (ts.isClassDeclaration(node)) {
      await inspectInjectableClassForSC6020(node);
      const isCtrl = hasDecoratorNamed(node, "Controller");
      const isCmd = hasDecoratorNamed(node, "Command");
      const isJob = hasDecoratorNamed(node, "Job");
      const isInj = hasDecoratorNamed(node, "Injectable");
      nextCtx = {
        ...ctx,
        insideGovernedClass: isCtrl || isCmd || isJob || isInj,
      };
    } else if (ts.isMethodDeclaration(node)) {
      const parentCls = ts.isClassDeclaration(node.parent) ? node.parent : undefined;
      const mName = node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
        ? node.name.text
        : "";
      const isBoundaryHandler = Boolean(
        parentCls
        && ((hasDecoratorNamed(parentCls, "Controller") && hasDecoratorNamed(node, ROUTE_DECORATORS))
          || ((hasDecoratorNamed(parentCls, "Command") || hasDecoratorNamed(parentCls, "Job"))
            && BOUNDARY_ENTRY_METHODS.has(mName))),
      );
      const isAsync = hasModifierKind(node, ts.SyntaxKind.AsyncKeyword);
      nextCtx = {
        ...ctx,
        inHotAsyncOrBoundary: isAsync || isBoundaryHandler,
        inAsyncFunctionBody: isAsync,
      };
    } else if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      const isAsync = hasModifierKind(node, ts.SyntaxKind.AsyncKeyword);
      const parentCall = ts.isCallExpression(node.parent) ? node.parent : undefined;
      const parentCallee = parentCall ? unwrapExpr(parentCall.expression) : undefined;
      const parentCalleeName = parentCallee
        ? (ts.isIdentifier(parentCallee)
            ? parentCallee.text
            : ts.isPropertyAccessExpression(parentCallee)
              ? parentCallee.name.text
              : "")
        : "";
      const isAspectCallback = ASPECT_BUILDER_FUNCTIONS.has(parentCalleeName);
      nextCtx = {
        ...ctx,
        inHotAsyncOrBoundary: isAsync || isAspectCallback || (ts.isArrowFunction(node) && ctx.inHotAsyncOrBoundary),
        inAsyncFunctionBody: isAsync,
      };
    } else if (ts.isConstructorDeclaration(node) || ts.isClassStaticBlockDeclaration(node)) {
      nextCtx = {
        ...ctx,
        inHotAsyncOrBoundary: false,
        inAsyncFunctionBody: false,
      };
    }

    if (ts.isCallExpression(node)) {
      // 1. SC6019 (Roslyn CA1849): Synchronous blocking I/O in async / request / job hot path
      if (nextCtx.inHotAsyncOrBoundary) {
        const callee = unwrapExpr(node.expression);
        let matchedSyncMethod: string | undefined;
        let fix: DiagnosticFix | undefined;

        if (ts.isIdentifier(callee) && directSyncImportModules.has(callee.text)) {
          const canonicalSync = directSyncImportModules.get(callee.text)!;
          matchedSyncMethod = canonicalSync;
          const asyncHelper = FS_SYNC_TO_ASYNC_PROMISE_METHOD[canonicalSync];
          if (asyncHelper && nextCtx.inAsyncFunctionBody && callee.text === canonicalSync) {
            const argsText = node.arguments.map((a) => a.getText(source)).join(", ");
            fix = {
              type: "replace_sync_io_call",
              targetFile: file,
              line: lineOf(node),
              callText: node.getText(source),
              replacementText: `await ${asyncHelper}(${argsText})`,
              importPromisesSymbol: asyncHelper,
            };
          }
        } else if (ts.isPropertyAccessExpression(callee) && Object.hasOwn(BLOCKING_SYNC_CALL_CATALOG, callee.name.text)) {
          const recv = unwrapExpr(callee.expression);
          const syncName = callee.name.text;
          const isFsReceiver = ts.isIdentifier(recv) && (fsNamespaceIdentifiers.has(recv.text) || recv.text === "fs");
          const recvSym = await checker.getSymbolAtLocation(recv);
          const declFile = (await ts.declarationsOf(recvSym))[0]?.getSourceFile().fileName ?? "";
          const isNodeDeclaration = isFsReceiver || declFile.includes("node") || declFile.endsWith(".d.ts");
          if (isNodeDeclaration) {
            matchedSyncMethod = syncName;
            const asyncHelper = FS_SYNC_TO_ASYNC_PROMISE_METHOD[syncName];
            if (asyncHelper && nextCtx.inAsyncFunctionBody && isFsReceiver && ts.isIdentifier(recv)) {
              const argsText = node.arguments.map((a) => a.getText(source)).join(", ");
              fix = {
                type: "replace_sync_io_call",
                targetFile: file,
                line: lineOf(node),
                callText: node.getText(source),
                replacementText: `await ${recv.text}.promises.${asyncHelper}(${argsText})`,
              };
            }
          }
        }

        if (matchedSyncMethod) {
          const asyncAlternative = BLOCKING_SYNC_CALL_CATALOG[matchedSyncMethod]!;
          pushDiag(
            "source-sync-io-in-async-handler",
            "SC6019",
            node,
            `Synchronous blocking call "${node.expression.getText(source)}(...)" freezes the single-threaded event loop inside an async/operation hot path (Roslyn CA1849).`,
            `Replace "${matchedSyncMethod}(...)" with ${asyncAlternative}.`,
            fix,
          );
        }
      }

      // 2. SC6021 (Roslyn CA2254): Dynamic template interpolation / concatenation in structured logging
      const logMatch = await isStructuredLoggerCall(node, checker, nextCtx.insideGovernedClass);
      if (logMatch && (await isDynamicStringMessageTemplate(logMatch.templateArg, checker))) {
        pushDiag(
          "source-dynamic-log-template",
          "SC6021",
          logMatch.templateArg,
          `Structured logging call "${logMatch.loggerLabel}(...)" uses a non-static message template "${logMatch.templateArg.getText(source)}" (Roslyn CA2254), causing high-cardinality log templates and bypassing structured field indexing/redaction.`,
          `Pass a static string literal message template and attach dynamic values as a structured context object (e.g. ${logMatch.loggerLabel}("Operation completed", { id })).`,
        );
      }
    }

    await ts.forEachChildAsync(node, (child) => walk(child, nextCtx));
  };

  await walk(source, {
    inHotAsyncOrBoundary: false,
    inAsyncFunctionBody: false,
    insideGovernedClass: false,
  });

  return diagnostics;
}
