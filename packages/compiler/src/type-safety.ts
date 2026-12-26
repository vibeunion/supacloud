import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { acquireIncrementalProgramSession, retainTypeServers } from "./program";
import type {
  CachedFileImportsEntry,
  DependencyGraphCache,
  Diagnostic,
  TypeSafetyOptions,
} from "./types";
import { isDeliveryArtifactPath } from "./delivery-files";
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
  cache?: DependencyGraphCache;
  changedPaths?: readonly string[];
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function cloneDiagnostics(items: readonly Diagnostic[]): Diagnostic[] {
  return items.map((item) => ({ ...item }));
}

function hasTopLevelExportModifier(statement: ts.Statement): boolean {
  if (!ts.canHaveModifiers(statement)) return false;
  return statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function isAmbientOrGlobalFile(sf: ts.SourceFile): boolean {
  if (sf.isDeclarationFile) return true;
  const isModule = sf.statements.some((statement) =>
    ts.isImportDeclaration(statement)
    || ts.isExportDeclaration(statement)
    || ts.isExportAssignment(statement)
    || ts.isImportEqualsDeclaration(statement)
    || hasTopLevelExportModifier(statement),
  );
  if (!isModule) return true;
  if (!sf.text.includes("declare")) return false;
  return descendantsOfKind(sf, ts.isModuleDeclaration).some((decl) =>
    (ts.isIdentifier(decl.name) && decl.name.text === "global")
    || ts.isStringLiteral(decl.name),
  );
}

function extractImportSpecifiers(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  for (const statement of sf.statements) {
    let spec: string | undefined;
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      spec = statement.moduleSpecifier.text;
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      spec = statement.moduleSpecifier.text;
    } else if (
      ts.isImportEqualsDeclaration(statement)
      && ts.isExternalModuleReference(statement.moduleReference)
      && ts.isStringLiteral(statement.moduleReference.expression)
    ) {
      spec = statement.moduleReference.expression.text;
    }
    if (spec && !spec.startsWith("node:")) out.push(spec);
  }
  return out;
}

async function computeProgramClosureHashes(
  rootDir: string,
  program: ts.Program,
  importsCache: Map<string, CachedFileImportsEntry> | undefined,
): Promise<Map<string, string>> {
  const trackedFiles = program
    .getSourceFiles()
    .filter((sf) => !sf.fileName.includes("/node_modules/"));
  const trackedByRel = new Map<string, ts.SourceFile>();
  for (const sf of trackedFiles) {
    trackedByRel.set(normalizeRelative(rootDir, sf.fileName), sf);
  }

  if (importsCache && importsCache.size > 0) {
    let setChanged = importsCache.size !== trackedByRel.size;
    if (!setChanged) {
      for (const rel of trackedByRel.keys()) {
        if (!importsCache.has(rel)) {
          setChanged = true;
          break;
        }
      }
    }
    if (setChanged) importsCache.clear();
  }

  const graph = new Map<string, CachedFileImportsEntry>();
  for (const [rel, sf] of trackedByRel.entries()) {
    const hash = sha256Hex(sf.text);
    const cached = importsCache?.get(rel);
    if (cached && cached.hash === hash) {
      graph.set(rel, cached);
      continue;
    }
    const resolvedImports = new Set<string>();
    for (const moduleName of extractImportSpecifiers(sf)) {
      const resolved = (await program.resolveModuleName(moduleName, sf.fileName)).resolvedModule?.resolvedFileName;
      if (!resolved || resolved.includes("/node_modules/")) continue;
      const targetSf = program.getSourceFile(resolved);
      if (targetSf && !targetSf.fileName.includes("/node_modules/")) {
        resolvedImports.add(normalizeRelative(rootDir, targetSf.fileName));
      }
    }
    const entry: CachedFileImportsEntry = {
      hash,
      imports: [...resolvedImports].sort(),
      isAmbientOrGlobal: isAmbientOrGlobalFile(sf),
    };
    importsCache?.set(rel, entry);
    graph.set(rel, entry);
  }

  const ambientPairs: Array<readonly [string, string]> = [];
  for (const [file, entry] of graph.entries()) {
    if (entry.isAmbientOrGlobal) ambientPairs.push([file, entry.hash]);
  }
  ambientPairs.sort(([a], [b]) => a.localeCompare(b));
  const globalAmbientHash = sha256Hex(JSON.stringify(ambientPairs));

  const closureHashes = new Map<string, string>();
  for (const startFile of graph.keys()) {
    const visited = new Set<string>([startFile]);
    const queue: string[] = [startFile];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (!current) continue;
      const node = graph.get(current);
      if (!node) continue;
      for (const dep of node.imports) {
        if (!visited.has(dep) && graph.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    const pairs = [...visited]
      .sort()
      .map((file) => [file, graph.get(file)?.hash ?? ""] as const);
    closureHashes.set(startFile, sha256Hex(JSON.stringify({ globalAmbientHash, pairs })));
  }
  return closureHashes;
}

export async function scanGeneratedArtifacts(
  artifacts: Record<string, string | undefined>,
  strict = true,
  cache?: DependencyGraphCache,
): Promise<Diagnostic[]> {
  const generatedCache = cache ? (cache.generatedSafetyByFile ??= new Map()) : undefined;
  const diagnostics: Diagnostic[] = [];
  for (const [file, content] of Object.entries(artifacts)) {
    if (content === undefined) continue;
    const contentHash = sha256Hex(content);
    const cached = generatedCache?.get(file);
    if (cached && cached.hash === contentHash && cached.strict === strict) {
      diagnostics.push(...cloneDiagnostics(cached.diagnostics));
      continue;
    }
    const sourceFile = (await ts.createSourceFile(
      file,
      content,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    ));
    const fileDiagnostics: Diagnostic[] = [];
    for (const node of descendantsOfKind(sourceFile, isAnyKeyword)) {
      fileDiagnostics.push({ ...makeDiagnostic(
        "generated-any",
        `生成产物 ${file} 包含 any；严格生成模式要求使用 unknown、具体接口或泛型约束。`,
        sourceFile,
        node,
        strict,
      ), file });
    }
    generatedCache?.set(file, {
      hash: contentHash,
      strict,
      diagnostics: cloneDiagnostics(fileDiagnostics),
    });
    diagnostics.push(...fileDiagnostics);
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
  const normalizedOutDir = options.outDir ? normalizeRelative(rootDir, options.outDir) : undefined;
  const rootNames = (await ts.sys.readDirectory(
    rootDir,
    [".ts", ".tsx", ".mts", ".cts"],
    ["node_modules", "dist"],
    include,
  )).filter((file) => isProductionSourcePath(
    rootDir,
    file,
    [...DEFAULT_EXCLUDES, ...(options.exclude ?? [])],
    normalizedOutDir,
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
  const session = await acquireIncrementalProgramSession(rootDir, "strict", {
    cwd: dirname(configPath),
    compilerOptions,
  });
  const tsChangedPaths = (options.changedPaths ?? []).filter((path) => /\.(?:tsx?|mts|cts)$/.test(path));
  const program = (await session.update(rootNames, tsChangedPaths)).program;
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
  for (const diagnostic of await program.getGlobalDiagnostics()) {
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

  const strictFlag = options.strict ?? false;
  const configHash = sha256Hex(JSON.stringify({
    compilerOptions,
    strict: strictFlag,
    allowAlternativeLibraries: options.allowAlternativeLibraries ?? [],
    excludes,
    outDir: outDir ?? "",
  }));
  const strictImportsCache = options.cache ? (options.cache.strictFileImportsByFile ??= new Map()) : undefined;
  const productionCache = options.cache ? (options.cache.productionSafetyByFile ??= new Map()) : undefined;
  const closureHashes = options.cache
    ? await computeProgramClosureHashes(rootDir, program, strictImportsCache)
    : undefined;
  const activeProductionFiles = new Set<string>();

  for (const sourceFile of sourceFiles) {
    const relFile = normalizeRelative(rootDir, sourceFile.fileName);
    activeProductionFiles.add(relFile);
    const closureHash = closureHashes?.get(relFile) ?? sha256Hex(sourceFile.text);
    const cached = productionCache?.get(relFile);
    if (cached && cached.configHash === configHash && cached.closureHash === closureHash) {
      diagnostics.push(...cloneDiagnostics(cached.diagnostics));
      continue;
    }

    const fileDiagnostics: Diagnostic[] = [];
    for (const diagnostic of [
      ...(await program.getSyntacticDiagnostics(sourceFile)),
      ...(await program.getSemanticDiagnostics(sourceFile)),
    ]) {
      fileDiagnostics.push({
        severity: "error",
        code: moduleResolutionCodes.has(diagnostic.code) ? "source-config" : "source-typescript",
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
        ...(diagnostic.file ? { file: normalizeRelative(rootDir, diagnostic.file.fileName) } : {}),
        ...(diagnostic.file && diagnostic.start !== undefined
          ? { line: diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1 } : {}),
        errorCode: `TS${diagnostic.code}`,
      });
    }
    await scanSourceFile(sourceFile, checker, rootDir, fileDiagnostics, strictFlag);
    fileDiagnostics.push(...(await scanSourceSemantics(
      sourceFile, checker, relFile, rootDir,
      options.allowAlternativeLibraries === undefined ? {} : { allowAlternativeLibraries: options.allowAlternativeLibraries },
    )));
    fileDiagnostics.push(...(await scanQuerySql(
      sourceFile, checker, relFile, strictFlag,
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
        fileDiagnostics.push({
          severity: "error",
          code: "source-type-suppression",
          message: "Production source must not suppress TypeScript checking; keep negative type fixtures in tests.",
          file: relFile,
          line: sourceFile.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1,
          errorCode: TYPE_SAFETY_DIAGNOSTIC_CODES["source-type-suppression"].errorCode,
          docsUrl: TYPE_SAFETY_DIAGNOSTIC_CODES["source-type-suppression"].docsUrl,
        });
      }
    }
    productionCache?.set(relFile, {
      configHash,
      closureHash,
      diagnostics: cloneDiagnostics(fileDiagnostics),
    });
    diagnostics.push(...fileDiagnostics);
  }
  if (productionCache) {
    for (const key of [...productionCache.keys()]) {
      if (!activeProductionFiles.has(key)) productionCache.delete(key);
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
  if (isDeliveryArtifactPath(rootDir, sourceFile.fileName)) return false;
  if (outDir && (relativePath === outDir || relativePath.startsWith(`${outDir}/`))) return false;
  return !excludes.some((pattern) => globMatches(relativePath, pattern));
}

function isProductionSourcePath(
  rootDir: string,
  filePath: string,
  excludes: string[],
  outDir?: string,
): boolean {
  const relativePath = normalizeRelative(rootDir, filePath);
  if (isDeliveryArtifactPath(rootDir, filePath)) return false;
  if (outDir && (relativePath === outDir || relativePath.startsWith(`${outDir}/`))) return false;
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
