import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { acquireIncrementalProgramSession, retainTypeServers } from "./program";
import type { Diagnostic, TypeSafetyOptions } from "./types";
import { scanQuerySql, SQL_SAFETY_DIAGNOSTIC_CODES } from "./sql-safety";
import { scanSourceSemantics, SOURCE_SEMANTIC_DIAGNOSTIC_CODES } from "./source-semantics";

const DEFAULT_EXCLUDES = [
  "**/*.test.ts",
  "**/*.spec.ts",
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
  "**/fixtures/**",
  "**/generated/**",
  "**/dist/**",
  "**/*.d.ts",
];

export const TYPE_SAFETY_DIAGNOSTIC_CODES = {
  ...SQL_SAFETY_DIAGNOSTIC_CODES,
  ...SOURCE_SEMANTIC_DIAGNOSTIC_CODES,
  "generated-any": { errorCode: "SC6001", docsUrl: "https://supacloud.dev/errors/SC6001" },
  "source-any": { errorCode: "SC6002", docsUrl: "https://supacloud.dev/errors/SC6002" },
  "source-type-assertion": { errorCode: "SC6003", docsUrl: "https://supacloud.dev/errors/SC6003" },
  "source-non-null-assertion": { errorCode: "SC6004", docsUrl: "https://supacloud.dev/errors/SC6004" },
  "source-implicit-widening": { errorCode: "SC6005", docsUrl: "https://supacloud.dev/errors/SC6005" },
  "source-type-suppression": { errorCode: "SC6006", docsUrl: "https://supacloud.dev/errors/SC6006" },
} as const;

export interface TypeSafetyScanOptions extends TypeSafetyOptions {
  rootDir: string;
  include?: readonly string[];
  outDir?: string;
  strict?: boolean;
}

export async function scanGeneratedArtifacts(
  artifacts: Record<string, string | undefined>,
  strict = true,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  for (const [file, content] of Object.entries(artifacts)) {
    if (content === undefined) continue;
    const sourceFile = (await ts.createSourceFile(
      file,
      content,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    ));
    for (const node of descendantsOfKind(sourceFile, isAnyKeyword)) {
      diagnostics.push({ ...makeDiagnostic(
        "generated-any",
        `生成产物 ${file} 包含 any；严格生成模式要求使用 unknown、具体接口或泛型约束。`,
        sourceFile,
        node,
        strict,
      ), file });
    }
  }
  return diagnostics;
}

export async function scanProductionSource(options: TypeSafetyScanOptions): Promise<Diagnostic[]> {
  return retainTypeServers(() => scanProductionSourceNow(options));
}

async function scanProductionSourceNow(options: TypeSafetyScanOptions): Promise<Diagnostic[]> {
  const rootDir = resolve(options.rootDir);
  const configPath = ts.findConfigFile(rootDir, ts.sys.fileExists) ?? join(rootDir, "tsconfig.json");
  const projectConfig: { options: ts.CompilerOptions; errors: readonly ts.Diagnostic[] } = existsSync(configPath)
    ? (await readProjectConfig(configPath))
    : {
        options: {
          strict: true,
          experimentalDecorators: true,
          skipLibCheck: true,
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
        },
        errors: [],
      };
  const include = options.include ?? ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"];
  const rootNames = (await ts.sys.readDirectory(
    rootDir,
    [".ts", ".tsx", ".mts", ".cts"],
    ["node_modules", "dist"],
    include,
  )).filter((file) => isProductionSourcePath(
    rootDir,
    file,
    [...DEFAULT_EXCLUDES, ...(options.exclude ?? [])],
  ));
  // Project settings retain resolution and emit metadata, but cannot weaken application typing.
  const compilerOptions: ts.CompilerOptions = {
    ...projectConfig.options,
    noCheck: false,
    strict: true,
    noImplicitAny: true,
    strictNullChecks: true,
    strictFunctionTypes: true,
    strictBindCallApply: true,
    strictPropertyInitialization: true,
    strictBuiltinIteratorReturn: true,
    noImplicitThis: true,
    useUnknownInCatchVariables: true,
    alwaysStrict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noImplicitOverride: true,
    noPropertyAccessFromIndexSignature: true,
    noFallthroughCasesInSwitch: true,
    forceConsistentCasingInFileNames: true,
    noEmit: true,
  };
  // Reuse the strict server for this project. Creating one per compile copies
  // every default library, including lib.dom.d.ts, and that stalls under CI load.
  // Empty hints still recheck: the session hashes files it already loaded.
  const session = await acquireIncrementalProgramSession(rootDir, "strict", {
    cwd: dirname(configPath),
    compilerOptions,
  });
  const program = (await session.update(rootNames, [])).program;
  const outDir = options.outDir ? normalizeRelative(rootDir, options.outDir) : undefined;
  const excludes = [...DEFAULT_EXCLUDES, ...(options.exclude ?? [])];
  const sourceFiles = program
    .getSourceFiles()
    .filter((sourceFile) => isProductionSource(rootDir, sourceFile, excludes, outDir));

  const diagnostics: Diagnostic[] = [...projectConfig.errors, ...(await program.getOptionsDiagnostics())]
    .map((diagnostic) => ({
      severity: "error",
      code: "source-config",
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      file: diagnostic.file ? normalizeRelative(rootDir, diagnostic.file.fileName) : normalizeRelative(rootDir, configPath),
      ...(diagnostic.file && diagnostic.start !== undefined
        ? { line: diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1 }
        : {}),
      errorCode: `TS${diagnostic.code}`,
    }));
  const checker = program.getTypeChecker();
  // Resolution failures are configuration errors, but must still block emission.
  const moduleResolutionCodes = new Set([2307, 2688, 2792]);
  for (const diagnostic of [
    ...(await program.getGlobalDiagnostics()),
    ...(await ts.asyncFlatMap(sourceFiles, async (sourceFile) => [
      ...(await program.getSyntacticDiagnostics(sourceFile)),
      ...(await program.getSemanticDiagnostics(sourceFile)),
    ])),
  ]) {
    diagnostics.push({
      severity: "error",
      code: moduleResolutionCodes.has(diagnostic.code) ? "source-config" : "source-typescript",
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      ...(diagnostic.file ? { file: normalizeRelative(rootDir, diagnostic.file.fileName) } : {}),
      ...(diagnostic.file && diagnostic.start !== undefined
        ? { line: diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1 } : {}),
      errorCode: `TS${diagnostic.code}`,
    });
  }
  for (const sourceFile of sourceFiles) {
    (await scanSourceFile(sourceFile, checker, rootDir, diagnostics, options.strict ?? false));
    diagnostics.push(...(await scanSourceSemantics(
      sourceFile, checker, normalizeRelative(rootDir, sourceFile.fileName), rootDir,
      options.allowAlternativeLibraries === undefined ? {} : { allowAlternativeLibraries: options.allowAlternativeLibraries },
    )));
    diagnostics.push(...(await scanQuerySql(
      sourceFile, checker, normalizeRelative(rootDir, sourceFile.fileName), options.strict ?? false,
    )));
    const scanner = ts.createScanner(false, sourceFile.languageVariant, sourceFile.text);
    let previousTokenStart = -1;
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFile; kind = scanner.scan()) {
      // The native TypeScript scanner can return a token without advancing when
      // it meets a hash symbol it cannot classify (for example `#>>` inside a
      // template literal). Stop at the stall instead of spinning forever.
      const tokenStart = scanner.getTokenStart();
      if (tokenStart === previousTokenStart) break;
      previousTokenStart = tokenStart;
      if ((kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia)
        && /@ts-(?:ignore|nocheck|expect-error)\b/.test(scanner.getTokenText())) {
        diagnostics.push({
          severity: "error",
          code: "source-type-suppression",
          message: "Production source must not suppress TypeScript checking; keep negative type fixtures in tests.",
          file: normalizeRelative(rootDir, sourceFile.fileName),
          line: sourceFile.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1,
          errorCode: TYPE_SAFETY_DIAGNOSTIC_CODES["source-type-suppression"].errorCode,
          docsUrl: TYPE_SAFETY_DIAGNOSTIC_CODES["source-type-suppression"].docsUrl,
        });
      }
    }
  }
  return diagnostics;
}

async function scanSourceFile(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  rootDir: string,
  diagnostics: Diagnostic[],
  strict: boolean,
): Promise<void> {
  for (const node of descendantsOfKind(sourceFile, isAnyKeyword)) {
    diagnostics.push(makeDiagnostic(
      "source-any",
      "生产源码使用了显式 any；请改用 unknown、具体接口或泛型约束。",
      sourceFile,
      node,
      strict,
      rootDir,
    ));
  }

  for (const node of descendants(sourceFile)) {
    if (ts.isAsExpression(node)) {
      if (ts.isAsExpression(node.parent) || ts.isTypeAssertion(node.parent)) continue;
      const assertedType = node.type.getText(sourceFile);
      if (assertedType === "const") continue;
      diagnostics.push(makeDiagnostic(
        "source-type-assertion",
        `生产源码包含类型断言 ${node.getText(sourceFile)}；请优先使用类型守卫、satisfies 或显式边界解析。`,
        sourceFile,
        node,
        strict,
        rootDir,
      ));
    } else if (ts.isTypeAssertion(node)) {
      if (ts.isAsExpression(node.parent) || ts.isTypeAssertion(node.parent)) continue;
      diagnostics.push(makeDiagnostic(
        "source-type-assertion",
        `生产源码包含类型断言 ${node.getText(sourceFile)}；请优先使用类型守卫、satisfies 或显式边界解析。`,
        sourceFile,
        node,
        strict,
        rootDir,
      ));
    } else if (ts.isNonNullExpression(node)) {
      diagnostics.push(makeDiagnostic(
        "source-non-null-assertion",
        `生产源码包含非空断言 ${node.getText(sourceFile)}；请显式处理 null/undefined。`,
        sourceFile,
        node,
        strict,
        rootDir,
      ));
    }
  }

  for (const declaration of descendantsOfKind(sourceFile, ts.isVariableDeclaration)) {
    const initializer = declaration.initializer;
    if (!initializer || declaration.type) continue;
    const declarationType = (await checker.getTypeAtLocation(declaration.name));
    const initializerType = (await checker.getTypeAtLocation(initializer));
    for (const name of bindingNames(declaration.name)) {
      if (isAnyType((await checker.getTypeAtLocation(name)))) {
        diagnostics.push(makeDiagnostic(
          "source-any",
          "生产源码中的变量被推断为 any；请为边界数据提供解析类型或显式 unknown。",
          sourceFile,
          name,
          strict,
          rootDir,
        ));
      }
    }
    if (isAnyType(declarationType)) continue;
    if (isLetDeclaration(declaration)
      && isLiteralSyntax(initializer)
      && !isLiteralType(declarationType)) {
      diagnostics.push(makeDiagnostic(
        "source-implicit-widening",
        `变量 ${declaration.name.getText(sourceFile)} 的字面量类型从 ${(await checker.typeToString(initializerType, initializer))} 隐式宽化为 ${(await checker.typeToString(declarationType, declaration))}；请补充类型或使用 const。`,
        sourceFile,
        declaration,
        strict,
        rootDir,
      ));
    }
    if (ts.isObjectLiteralExpression(initializer)
      && isConstDeclaration(declaration)
      && initializer.getText(sourceFile).length > 0
      && initializer.properties.some((property) =>
        ts.isPropertyAssignment(property)
        && property.initializer !== undefined
        && !ts.isAsExpression(property.initializer)
        && isLiteralExpression(property.initializer))) {
      diagnostics.push(makeDiagnostic(
        "source-implicit-widening",
        `常量对象 ${declaration.name.getText(sourceFile)} 的字面量属性会隐式宽化；请补充对象类型或使用 as const。`,
        sourceFile,
        declaration,
        strict,
        rootDir,
      ));
    }
  }

  for (const parameter of descendantsOfKind(sourceFile, ts.isParameterDeclaration)) {
    if (parameter.type) continue;
    for (const name of bindingNames(parameter.name)) {
      if (isAnyType((await checker.getTypeAtLocation(name)))) {
        diagnostics.push(makeDiagnostic(
          "source-any",
          "生产源码中的参数被推断为 any；请补充参数类型。",
          sourceFile,
          name,
          strict,
          rootDir,
        ));
      }
    }
  }
}

const projectConfigCache = new Map<string, { text: string; value: { options: ts.CompilerOptions; errors: readonly ts.Diagnostic[] } }>();

async function readProjectConfig(configPath: string): Promise<{
  options: ts.CompilerOptions;
  errors: readonly ts.Diagnostic[];
}> {
  const text = readFileSync(configPath, "utf8");
  const cached = projectConfigCache.get(configPath);
  if (cached?.text === text) return cached.value;
  const config = (await ts.readConfigFile(configPath, (file) => readFileSync(file, "utf8")));
  let value: { options: ts.CompilerOptions; errors: readonly ts.Diagnostic[] };
  if (config.error) value = { options: {}, errors: [config.error] };
  else {
    const parsed = (await ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath)));
    value = { options: parsed.options, errors: parsed.errors };
  }
  projectConfigCache.set(configPath, { text, value });
  if (projectConfigCache.size > 8) {
    const oldest = projectConfigCache.keys().next().value;
    if (oldest !== undefined) projectConfigCache.delete(oldest);
  }
  return value;
}

function isProductionSource(
  rootDir: string,
  sourceFile: ts.SourceFile,
  excludes: string[],
  outDir?: string,
): boolean {
  const relativePath = normalizeRelative(rootDir, sourceFile.fileName);
  if (sourceFile.isDeclarationFile || relativePath.startsWith("../") || relativePath.includes("node_modules/")) return false;
  if (outDir && (relativePath === outDir || relativePath.startsWith(`${outDir}/`))) return false;
  return !excludes.some((pattern) => globMatches(relativePath, pattern));
}

function isProductionSourcePath(rootDir: string, filePath: string, excludes: string[]): boolean {
  const relativePath = normalizeRelative(rootDir, filePath);
  return !relativePath.startsWith("../")
    && !relativePath.includes("node_modules/")
    && !excludes.some((pattern) => globMatches(relativePath, pattern));
}

function globMatches(value: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "§/")
    .replace(/\*\*/g, "§§")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/§\//g, "(?:.*/)?")
    .replace(/§§/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

function bindingNames(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) =>
    ts.isBindingElement(element) && element.name ? bindingNames(element.name) : [],
  );
}

function isLiteralExpression(node: ts.Node | undefined): node is ts.Expression {
  if (!node) return false;
  return [
    ts.SyntaxKind.StringLiteral,
    ts.SyntaxKind.NumericLiteral,
    ts.SyntaxKind.TrueKeyword,
    ts.SyntaxKind.FalseKeyword,
  ].includes(node.kind);
}

function isLiteralSyntax(node: ts.Node): boolean {
  return ts.isStringLiteral(node)
    || ts.isNumericLiteral(node)
    || node.kind === ts.SyntaxKind.TrueKeyword
    || node.kind === ts.SyntaxKind.FalseKeyword;
}

function isLiteralType(type: ts.Type): boolean {
  return (type.flags & (
    ts.TypeFlags.StringLiteral
    | ts.TypeFlags.NumberLiteral
    | ts.TypeFlags.BooleanLiteral
    | ts.TypeFlags.BigIntLiteral
  )) !== 0;
}

function isAnyType(type: ts.Type): boolean {
  return (type.flags & ts.TypeFlags.Any) !== 0;
}

function isLetDeclaration(declaration: ts.VariableDeclaration): boolean {
  return ts.isVariableDeclarationList(declaration.parent)
    && (declaration.parent.flags & ts.NodeFlags.Let) !== 0;
}

function isConstDeclaration(declaration: ts.VariableDeclaration): boolean {
  return ts.isVariableDeclarationList(declaration.parent)
    && (declaration.parent.flags & ts.NodeFlags.Const) !== 0;
}

function descendants(root: ts.Node): ts.Node[] {
  const result: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    result.push(node);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(root, visit);
  return result;
}

function descendantsOfKind<T extends ts.Node>(
  root: ts.Node,
  predicate: (node: ts.Node) => node is T,
): T[] {
  const result: T[] = [];
  const visit = (node: ts.Node): void => {
    if (predicate(node)) result.push(node);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(root, visit);
  return result;
}

function makeDiagnostic(
  code: Extract<keyof typeof TYPE_SAFETY_DIAGNOSTIC_CODES, string>,
  message: string,
  fileOrSourceFile: string | ts.SourceFile,
  node: ts.Node,
  strict: boolean,
  rootDir?: string,
): Diagnostic {
  const sourceFile = typeof fileOrSourceFile === "string" ? undefined : fileOrSourceFile;
  const file = typeof fileOrSourceFile === "string"
    ? fileOrSourceFile
    : rootDir
      ? normalizeRelative(rootDir, fileOrSourceFile.fileName)
      : fileOrSourceFile.fileName;
  const meta = TYPE_SAFETY_DIAGNOSTIC_CODES[code];
  return {
    severity: strict || code === "source-any" || code === "generated-any" ? "error" : "warn",
    code,
    message,
    file,
    ...(sourceFile
      ? { line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1 }
      : {}),
    errorCode: meta.errorCode,
    docsUrl: meta.docsUrl,
  };
}

function normalizeRelative(rootDir: string, filePath: string): string {
  return relative(rootDir, filePath).split(sep).join("/").replace(/^\.\//, "");
}

function isAnyKeyword(node: ts.Node): node is ts.KeywordTypeNode {
  return node.kind === ts.SyntaxKind.AnyKeyword;
}
