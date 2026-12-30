import { rename, readFile, writeFile, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { checkMigrationDependencies } from "./migration-policy";
import { migrateHttpProviderImports } from "./http-provider-migration";

export interface SourceMigrationIssue {
  code: string;
  message: string;
  file: string;
  line?: number;
}

export interface SourceMigrationResult {
  changed: boolean;
  content: string;
  replacements: number;
  issues: SourceMigrationIssue[];
}

export interface SupaCloudMigration {
  id: string;
  from: string;
  to: string;
  description: string;
  apply(source: string, fileName: string): SourceMigrationResult | Promise<SourceMigrationResult>;
}

export interface MigrateProjectOptions {
  rootDir: string;
  include?: readonly string[];
  write?: boolean;
  /** Source-format checkpoints, not npm package versions. Both are required together. */
  fromVersion?: string;
  toVersion?: string;
}

export interface MigrateFileResult {
  file: string;
  changed: boolean;
  replacements: number;
  issues: SourceMigrationIssue[];
}

export interface MigrateProjectResult {
  write: boolean;
  migrations: Array<Pick<SupaCloudMigration, "id" | "from" | "to" | "description">>;
  files: MigrateFileResult[];
  changedFiles: string[];
  issues: SourceMigrationIssue[];
}

const ROUTE_DECORATORS = new Set(["Get", "Post", "Put", "Patch", "Delete", "Head", "Options"]);

const MIGRATION_COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noEmit: true,
  skipLibCheck: true,
};

async function migrationCompilerOptions(rootDir?: string): Promise<ts.CompilerOptions> {
  if (!rootDir) return MIGRATION_COMPILER_OPTIONS;
  const configPath = ts.findConfigFile(rootDir, ts.sys.fileExists);
  if (!configPath) return MIGRATION_COMPILER_OPTIONS;
  const configHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (_diagnostic: ts.Diagnostic): void => {},
  } satisfies Parameters<typeof ts.getParsedCommandLineOfConfigFile>[2];
  const parsed = (await ts.getParsedCommandLineOfConfigFile(configPath, {}, configHost));
  if (!parsed || parsed.errors.length > 0) return MIGRATION_COMPILER_OPTIONS;
  return { ...parsed.options, noEmit: true, skipLibCheck: true };
}

function propertyName(property: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(property) || ts.isStringLiteral(property) || ts.isNumericLiteral(property)) return property.text;
  return undefined;
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

async function resolveSymbol(symbol: ts.Symbol | undefined, checker: ts.TypeChecker): Promise<ts.Symbol | undefined> {
  if (!symbol) return undefined;
  for (let guard = 0; guard < 4 && (symbol.flags & ts.SymbolFlags.Alias) !== 0; guard += 1) {
    const aliased = (await checker.getAliasedSymbol(symbol));
    if (aliased === symbol) break;
    symbol = aliased;
  }
  return symbol;
}

async function symbolForExpression(expression: ts.Expression, checker: ts.TypeChecker): Promise<ts.Symbol | undefined> {
  const location = ts.isIdentifier(expression)
    ? expression
    : ts.isPropertyAccessExpression(expression)
      ? expression.name
      : ts.isElementAccessExpression(expression) && expression.argumentExpression && ts.isStringLiteral(expression.argumentExpression)
        ? expression
        : undefined;
  return location ? (await resolveSymbol((await checker.getSymbolAtLocation(location)), checker)) : undefined;
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isTypeAssertion(current)
  ) {
    current = current.expression;
  }
  return current;
}

async function isDefineRouteContractCall(node: ts.CallExpression, checker: ts.TypeChecker): Promise<boolean> {
  const name = node.expression.getText(node.getSourceFile());
  if (name === "defineRouteContract" || name.endsWith(".defineRouteContract")) return true;
  return (await resolveSymbol((await checker.getSymbolAtLocation(node.expression)), checker))?.name === "defineRouteContract";
}

async function isRouteDecoratorCall(node: ts.CallExpression, checker: ts.TypeChecker): Promise<boolean> {
  // Route options are the second argument. Avoid instantiating unrelated schema
  // builder types (for example chained TypeBox transforms) without any options.
  if (node.arguments.length < 2) return false;
  const name = node.expression.getText(node.getSourceFile());
  if (ts.isIdentifier(node.expression) && ROUTE_DECORATORS.has(node.expression.text)) return true;
  if (ROUTE_DECORATORS.has(name)) return true;
  const resolved = (await resolveSymbol((await checker.getSymbolAtLocation(node.expression)), checker));
  return resolved ? ROUTE_DECORATORS.has(resolved.name) : false;
}

async function resolveStaticObjectLiteral(
  input: ts.Expression | undefined,
  checker: ts.TypeChecker,
  seen = new Set<ts.Node>(),
): Promise<ts.ObjectLiteralExpression | undefined> {
  if (!input) return undefined;
  const expression = unwrapExpression(input);
  if (seen.has(expression)) return undefined;
  seen.add(expression);
  if (ts.isObjectLiteralExpression(expression)) return expression;
  if (ts.isCallExpression(expression) && (await isDefineRouteContractCall(expression, checker))) {
    return (await resolveStaticObjectLiteral(expression.arguments[0], checker, seen));
  }

  const symbol = (await symbolForExpression(expression, checker));
  for (const declaration of (await ts.declarationsOf(symbol))) {
    if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
      const resolved = (await resolveStaticObjectLiteral(declaration.initializer, checker, seen));
      if (resolved) return resolved;
    }
  }
  return undefined;
}

interface TextReplacement {
  start: number;
  end: number;
  text: string;
}

interface RouteResponseMigrationPlan {
  replacementsByFile: Map<string, TextReplacement[]>;
  issues: SourceMigrationIssue[];
}

function displayFile(rootDir: string, fileName: string): string {
  const path = relative(rootDir, fileName);
  return path && !path.startsWith("..") ? path : fileName;
}

async function createMigrationProgram(
  fileNames: readonly string[],
  sourceOverrides: ReadonlyMap<string, string>,
  rootDir?: string,
): Promise<ts.Program> {
  const compilerOptions = (await migrationCompilerOptions(rootDir));
  return (await ts.createProgram(fileNames, compilerOptions, {
    ...(rootDir === undefined ? {} : { cwd: rootDir }), sources: sourceOverrides,
  }));
}

function routeResponseProperties(object: ts.ObjectLiteralExpression): {
  response: ts.PropertyAssignment | undefined;
  hasResponses: boolean;
  duplicateResponse: boolean;
} {
  const responseProperties = object.properties.filter((property): property is ts.PropertyAssignment =>
    ts.isPropertyAssignment(property) && propertyName(property.name) === "response",
  );
  return {
    response: responseProperties[0],
    hasResponses: object.properties.some((property) =>
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
      && propertyName(property.name) === "responses",
    ),
    duplicateResponse: responseProperties.length > 1,
  };
}

async function planRouteResponseMigration(
  sourceFiles: readonly ts.SourceFile[],
  checker: ts.TypeChecker,
  rootDir: string,
  includedFiles: ReadonlySet<string>,
): Promise<RouteResponseMigrationPlan> {
  const objects = new Map<string, ts.ObjectLiteralExpression>();
  const issues: SourceMigrationIssue[] = [];
  const issueKeys = new Set<string>();

  const addIssue = (issue: SourceMigrationIssue): void => {
    const key = `${issue.code}:${issue.file}:${issue.line ?? 0}`;
    if (issueKeys.has(key)) return;
    issueKeys.add(key);
    issues.push(issue);
  };

  for (const sourceFile of sourceFiles) {
    const sourcePath = resolve(sourceFile.fileName);
    if (!includedFiles.has(sourcePath)) continue;
    const visit = async (node: ts.Node): Promise<void> => {
      if (ts.isCallExpression(node) && (await isRouteDecoratorCall(node, checker))) {
        const options = node.arguments[1];
        const object = options && (await resolveStaticObjectLiteral(options, checker));
        if (object) {
          const objectPath = resolve(object.getSourceFile().fileName);
          const properties = routeResponseProperties(object);
          if (properties.response) {
            if (!includedFiles.has(objectPath)) {
              addIssue({
                code: "route-response-outside-migration-root",
                message: "Route contract is defined outside the migration file set; migrate its response property manually before upgrading.",
                file: displayFile(rootDir, objectPath),
                line: lineOf(object.getSourceFile(), properties.response),
              });
            } else {
              objects.set(`${objectPath}:${object.getStart(object.getSourceFile())}`, object);
            }
          }
        }
      }
      (await ts.forEachChildAsync(node, visit));
    };
    (await visit(sourceFile));
  }

  const replacementsByFile = new Map<string, TextReplacement[]>();
  for (const object of objects.values()) {
    const sourceFile = object.getSourceFile();
    const properties = routeResponseProperties(object);
    const response = properties.response;
    if (!response) continue;
    const file = displayFile(rootDir, sourceFile.fileName);
    if (properties.duplicateResponse) {
      addIssue({
        code: "route-response-duplicate",
        message: "Deprecated route contract contains multiple response properties; resolve it manually before migrating.",
        file,
        line: lineOf(sourceFile, response),
      });
    } else if (properties.hasResponses) {
      addIssue({
        code: "route-response-conflict",
        message: "Deprecated response cannot be migrated while responses is already declared; resolve the status map manually.",
        file,
        line: lineOf(sourceFile, response),
      });
    } else {
      const replacements = replacementsByFile.get(resolve(sourceFile.fileName)) ?? [];
      replacements.push({
        start: response.getStart(sourceFile),
        end: response.getEnd(),
        text: `responses: { 200: ${response.initializer.getText(sourceFile)} }`,
      });
      replacementsByFile.set(resolve(sourceFile.fileName), replacements);
    }
  }

  return { replacementsByFile, issues };
}

function applyReplacements(source: string, replacements: readonly TextReplacement[]): string {
  let content = source;
  for (const replacement of [...replacements].sort((left, right) => right.start - left.start)) {
    content = `${content.slice(0, replacement.start)}${replacement.text}${content.slice(replacement.end)}`;
  }
  return content;
}

async function migrateRouteResponse(source: string, fileName: string): Promise<SourceMigrationResult> {
  const absoluteFile = resolve(fileName);
  const sourceOverrides = new Map([[absoluteFile, source]]);
  await using program = (await createMigrationProgram([absoluteFile], sourceOverrides));
  const sourceFile = program.getSourceFile(absoluteFile);
  if (!sourceFile) {
    return {
      changed: false,
      content: source,
      replacements: 0,
      issues: [{
        code: "migration-source-unavailable",
        message: "Unable to parse the source file for migration.",
        file: fileName,
      }],
    };
  }
  const plan = (await planRouteResponseMigration(
    [sourceFile],
    program.getTypeChecker(),
    resolve("."),
    new Set([absoluteFile]),
  ));
  const replacements = plan.replacementsByFile.get(absoluteFile) ?? [];
  return {
    changed: replacements.length > 0,
    content: applyReplacements(source, replacements),
    replacements: replacements.length,
    issues: plan.issues,
  };
}

async function migrateRouteResponseProject(
  files: readonly string[],
  rootDir: string,
  sourceByPath: ReadonlyMap<string, string>,
): Promise<{ results: Map<string, SourceMigrationResult>; issues: SourceMigrationIssue[] }> {
  const absoluteFiles = files.map((file) => resolve(file));
  await using program = (await createMigrationProgram(absoluteFiles, sourceByPath, rootDir));
  const sourceFiles = absoluteFiles
    .map((file) => program.getSourceFile(file))
    .filter((file): file is ts.SourceFile => file !== undefined);
  const plan = (await planRouteResponseMigration(
    sourceFiles,
    program.getTypeChecker(),
    rootDir,
    new Set(absoluteFiles),
  ));
  const results = new Map<string, SourceMigrationResult>();
  for (const [file, replacements] of plan.replacementsByFile) {
    const source = sourceByPath.get(file);
    if (source === undefined) continue;
    results.set(file, {
      changed: replacements.length > 0,
      content: applyReplacements(source, replacements),
      replacements: replacements.length,
      issues: plan.issues.filter((issue) => resolve(rootDir, issue.file) === file),
    });
  }
  for (const issue of plan.issues) {
    const path = resolve(rootDir, issue.file);
    if (!results.has(path) && sourceByPath.has(path)) {
      results.set(path, {
        changed: false,
        content: sourceByPath.get(path) ?? "",
        replacements: 0,
        issues: [issue],
      });
    }
  }
  return { results, issues: plan.issues };
}

function isConfigContext(node: ts.Node, fileName: string): boolean {
  const normalized = fileName.replaceAll("\\", "/");
  if (/(?:^|\/)supacloud\.config\.[cm]?ts$/i.test(normalized)) return true;
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isCallExpression(current)) {
      const exprText = current.expression.getText(current.getSourceFile());
      if (exprText === "defineSupacloudConfig" || exprText.endsWith(".defineSupacloudConfig")) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}

function propertyRemovalRange(
  source: string,
  sourceFile: ts.SourceFile,
  prop: ts.ObjectLiteralElementLike,
): { start: number; end: number } {
  let start = prop.getStart(sourceFile);
  let end = prop.getEnd();

  // Check if a trailing comma follows the property
  let after = end;
  while (after < source.length && (source[after] === " " || source[after] === "\t")) after += 1;
  const hasTrailingComma = source[after] === ",";
  if (hasTrailingComma) {
    end = after + 1;
  }

  // Check if property occupies its own line
  let lineStart = start;
  while (lineStart > 0 && (source[lineStart - 1] === " " || source[lineStart - 1] === "\t")) {
    lineStart -= 1;
  }
  const atLineStart = lineStart === 0 || source[lineStart - 1] === "\n";

  let lineEnd = end;
  while (lineEnd < source.length && (source[lineEnd] === " " || source[lineEnd] === "\t")) {
    lineEnd += 1;
  }
  const atLineEnd = lineEnd === source.length || source[lineEnd] === "\n" || source[lineEnd] === "\r";

  if (atLineStart && atLineEnd) {
    start = lineStart;
    if (source[lineEnd] === "\r" && source[lineEnd + 1] === "\n") {
      end = lineEnd + 2;
    } else if (source[lineEnd] === "\n") {
      end = lineEnd + 1;
    } else {
      end = lineEnd;
    }
    return { start, end };
  }

  if (hasTrailingComma) {
    while (end < source.length && (source[end] === " " || source[end] === "\t")) end += 1;
    return { start, end };
  }

  // Last inline property: trim preceding comma if present
  let before = start;
  while (before > 0 && (source[before - 1] === " " || source[before - 1] === "\t")) before -= 1;
  if (before > 0 && source[before - 1] === ",") {
    start = before - 1;
  }
  return { start, end };
}

export async function migrateDeprecatedCompilerConfig(source: string, fileName: string): Promise<SourceMigrationResult> {
  const sourceFile = await ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const replacements: TextReplacement[] = [];
  const issues: SourceMigrationIssue[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && isConfigContext(node, fileName)) {
      const name = propertyName(node.name);
      if (name === "aotProfile") {
        const init = unwrapExpression(node.initializer);
        if (ts.isStringLiteral(init) && init.text === "balanced") {
          const raw = init.getText(sourceFile);
          const quote = raw.startsWith("'") ? "'" : '"';
          replacements.push({
            start: init.getStart(sourceFile),
            end: init.getEnd(),
            text: `${quote}compatible${quote}`,
          });
        }
      } else if (name === "typeSafety") {
        const obj = unwrapExpression(node.initializer);
        if (ts.isObjectLiteralExpression(obj)) {
          for (const prop of obj.properties) {
            if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
            const propKey = propertyName(prop.name);
            if (propKey === "noAnyInGenerated" || propKey === "scanProductionSource") {
              const range = propertyRemovalRange(source, sourceFile, prop);
              replacements.push({ start: range.start, end: range.end, text: "" });
            }
          }
        }
      } else if (name === "databaseGovernance") {
        const obj = unwrapExpression(node.initializer);
        if (ts.isObjectLiteralExpression(obj)) {
          for (const prop of obj.properties) {
            if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
            const propKey = propertyName(prop.name);
            if (propKey === "databaseUrlEnv") {
              issues.push({
                code: "deprecated-database-url-env-manual",
                message: "Deprecated `databaseGovernance.databaseUrlEnv` (SC9003) requires manual migration to the platform Management API context or an explicit local `databaseUrl`.",
                file: fileName,
                line: lineOf(sourceFile, prop),
              });
            } else if (propKey === "rpcBoundary" && ts.isPropertyAssignment(prop)) {
              const rpcObj = unwrapExpression(prop.initializer);
              if (ts.isObjectLiteralExpression(rpcObj)) {
                for (const rpcProp of rpcObj.properties) {
                  if (!ts.isPropertyAssignment(rpcProp) && !ts.isShorthandPropertyAssignment(rpcProp)) continue;
                  if (propertyName(rpcProp.name) === "legacy") {
                    issues.push({
                      code: "deprecated-legacy-rpc-boundary-manual",
                      message: "Deprecated `databaseGovernance.rpcBoundary.legacy` (SC9008) requires migrating legacy RPCs to `registry` / `catalog`.",
                      file: fileName,
                      line: lineOf(sourceFile, rpcProp),
                    });
                  }
                }
              }
            }
          }
        }
      } else if (name === "openApi") {
        const obj = unwrapExpression(node.initializer);
        if (ts.isObjectLiteralExpression(obj)) {
          for (const prop of obj.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            if (propertyName(prop.name) === "snapshots") {
              const init = unwrapExpression(prop.initializer);
              if (init.kind === ts.SyntaxKind.TrueKeyword) {
                replacements.push({
                  start: init.getStart(sourceFile),
                  end: init.getEnd(),
                  text: "false",
                });
              }
            }
          }
        }
      } else if (name === "permissions") {
        const obj = unwrapExpression(node.initializer);
        if (ts.isObjectLiteralExpression(obj)) {
          for (const prop of obj.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            if (propertyName(prop.name) === "syntax") {
              const init = unwrapExpression(prop.initializer);
              if (ts.isStringLiteral(init) && init.text === "dot") {
                issues.push({
                  code: "deprecated-dot-permission-syntax-manual",
                  message: "Deprecated `permissions.syntax: \"dot\"` (SC9009) requires migrating permissions to `resource:action` (`\"colon\"`).",
                  file: fileName,
                  line: lineOf(sourceFile, prop),
                });
              }
            }
          }
        }
      } else if (name === "delivery") {
        const obj = unwrapExpression(node.initializer);
        if (ts.isObjectLiteralExpression(obj)) {
          for (const prop of obj.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            if (propertyName(prop.name) === "build") {
              const buildObj = unwrapExpression(prop.initializer);
              if (ts.isObjectLiteralExpression(buildObj)) {
                for (const buildProp of buildObj.properties) {
                  if (!ts.isPropertyAssignment(buildProp)) continue;
                  if (propertyName(buildProp.name) === "legacyAllowRuntimeEval") {
                    const init = unwrapExpression(buildProp.initializer);
                    if (init.kind === ts.SyntaxKind.TrueKeyword) {
                      issues.push({
                        code: "deprecated-delivery-legacy-allow-runtime-eval-manual",
                        message: "Deprecated `delivery.build.legacyAllowRuntimeEval` (SC9006) bypasses zero-eval verification and must be removed.",
                        file: fileName,
                        line: lineOf(sourceFile, buildProp),
                      });
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return {
    changed: replacements.length > 0,
    content: applyReplacements(source, replacements),
    replacements: replacements.length,
    issues,
  };
}

const DEPRECATED_MODULE_SPECIFIER_REPLACEMENTS: Readonly<Record<string, string>> = {
  "@supacloud/elysia/bun-native": "@supacloud/host",
  "@supacloud/elysia/bun-native/router": "@supacloud/host/router",
  "@supacloud/devtools-contract": "@vibeunion/devtools-protocol",
};

export async function migrateElysiaHostTarget(source: string, fileName: string): Promise<SourceMigrationResult> {
  const sourceFile = await ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const replacements: TextReplacement[] = [];
  const issues: SourceMigrationIssue[] = [];

  const visitModuleSpecifier = (node: ts.Node, moduleSpecifier: ts.Expression | undefined): void => {
    if (!moduleSpecifier || !ts.isStringLiteral(moduleSpecifier)) return;
    const replacement = DEPRECATED_MODULE_SPECIFIER_REPLACEMENTS[moduleSpecifier.text];
    if (replacement !== undefined) {
      const raw = moduleSpecifier.getText(sourceFile);
      const quote = raw.startsWith("'") ? "'" : '"';
      replacements.push({
        start: moduleSpecifier.getStart(sourceFile),
        end: moduleSpecifier.getEnd(),
        text: `${quote}${replacement}${quote}`,
      });
      return;
    }
    if (moduleSpecifier.text === "@supacloud/approval/example") {
      issues.push({
        code: "deprecated-approval-example-import",
        message: "Deprecated `@supacloud/approval/example` must be replaced with schema.zmodel `@@meta(\"supacloud:approval\", ...)` and `@supacloud/approval/compiler`.",
        file: fileName,
        line: lineOf(sourceFile, node),
      });
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && propertyName(node.name) === "hostTarget" && isConfigContext(node, fileName)) {
      const range = propertyRemovalRange(source, sourceFile, node);
      replacements.push({ start: range.start, end: range.end, text: "" });
    } else if (ts.isImportDeclaration(node)) {
      visitModuleSpecifier(node, node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      visitModuleSpecifier(node, node.moduleSpecifier);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return {
    changed: replacements.length > 0,
    content: applyReplacements(source, replacements),
    replacements: replacements.length,
    issues,
  };
}


const GENERATED_OPENAPI_SPECIFIER_RE = /(?:^|\/)generated\/openapi(?:\.[cm]?[jt]s)?$/u;

export async function migrateOpenApiJsonToSerializer(
  source: string,
  fileName: string,
): Promise<SourceMigrationResult> {
  if (!source.includes("OPENAPI_JSON")) {
    return { changed: false, content: source, replacements: 0, issues: [] };
  }
  const sourceFile = await ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const replacements: TextReplacement[] = [];
  const localBindings = new Set<string>();
  const skipIdentifierPositions = new Set<number>();

  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (!GENERATED_OPENAPI_SPECIFIER_RE.test(stmt.moduleSpecifier.text)) continue;
    const namedBindings = stmt.importClause?.namedBindings;
    if (!namedBindings || !ts.isNamedImports(namedBindings)) continue;

    const hasSerializerAlready = namedBindings.elements.some(
      (el) => !el.isTypeOnly && (el.propertyName?.text ?? el.name.text) === "serializeOpenApiDocument",
    );
    const existingSerializerLocal = namedBindings.elements.find(
      (el) => !el.isTypeOnly && (el.propertyName?.text ?? el.name.text) === "serializeOpenApiDocument",
    )?.name.text;

    for (const el of namedBindings.elements) {
      const importedName = el.propertyName?.text ?? el.name.text;
      if (importedName !== "OPENAPI_JSON" || el.isTypeOnly) continue;
      localBindings.add(el.name.text);
      skipIdentifierPositions.add(el.name.getStart(sourceFile));
      if (el.propertyName) skipIdentifierPositions.add(el.propertyName.getStart(sourceFile));

      if (hasSerializerAlready && existingSerializerLocal === "serializeOpenApiDocument" && el.name.text === "OPENAPI_JSON") {
        // Remove duplicate specifier from `{ OPENAPI_JSON, serializeOpenApiDocument }`
        const elements = namedBindings.elements;
        const idx = elements.indexOf(el);
        let start = el.getStart(sourceFile);
        let end = el.getEnd();
        if (idx < elements.length - 1) {
          end = elements[idx + 1]!.getStart(sourceFile);
        } else if (idx > 0) {
          start = elements[idx - 1]!.getEnd();
        }
        replacements.push({ start, end, text: "" });
      } else {
        replacements.push({
          start: el.getStart(sourceFile),
          end: el.getEnd(),
          text: "serializeOpenApiDocument",
        });
      }
    }
  }

  if (localBindings.size === 0) {
    return { changed: false, content: source, replacements: 0, issues: [] };
  }

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && localBindings.has(node.text)) {
      const start = node.getStart(sourceFile);
      if (!skipIdentifierPositions.has(start)) {
        const parent = node.parent;
        const isDeclarationName =
          (ts.isPropertyAssignment(parent) && parent.name === node)
          || (ts.isPropertyAccessExpression(parent) && parent.name === node)
          || (ts.isBindingElement(parent) && parent.propertyName === node)
          || (ts.isExportSpecifier(parent));
        if (!isDeclarationName) {
          if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
            replacements.push({
              start,
              end: node.getEnd(),
              text: `${node.text}: serializeOpenApiDocument()`,
            });
          } else {
            replacements.push({
              start,
              end: node.getEnd(),
              text: "serializeOpenApiDocument()",
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return {
    changed: replacements.length > 0,
    content: applyReplacements(source, replacements),
    replacements: replacements.length,
    issues: [],
  };
}

function rewriteCommaSeparatedHeaderList(value: string): string | undefined {
  if (!value.includes(",") || !/\bx-project-ref\b/iu.test(value)) return undefined;
  const parts = value.split(",");
  if (parts.length < 2) return undefined;
  const tokens = parts.map((p) => p.trim());
  // Only rewrite header-like comma lists where every non-empty token is a valid HTTP header token
  if (!tokens.every((t) => t.length === 0 || /^[A-Za-z0-9-]+$/u.test(t))) return undefined;

  let sawLegacy = false;
  const hasCanonicalAlready = tokens.some((t) => t.toLowerCase() === "x-supacloud-project-ref");
  const out: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.toLowerCase() === "x-project-ref") {
      sawLegacy = true;
      if (!hasCanonicalAlready) {
        const leading = /^\s*/u.exec(part)?.[0] ?? "";
        out.push(`${leading}x-supacloud-project-ref`);
      }
    } else {
      out.push(part);
    }
  }
  return sawLegacy ? out.join(",") : undefined;
}

export async function migrateCanonicalProjectRefHeader(
  source: string,
  fileName: string,
): Promise<SourceMigrationResult> {
  if (!/x-project-ref/iu.test(source)) {
    return { changed: false, content: source, replacements: 0, issues: [] };
  }
  const sourceFile = await ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const replacements: TextReplacement[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const raw = node.getText(sourceFile);
      const quote = raw[0]!;
      if (/^x-project-ref$/iu.test(node.text)) {
        replacements.push({
          start: node.getStart(sourceFile),
          end: node.getEnd(),
          text: `${quote}x-supacloud-project-ref${quote}`,
        });
      } else {
        const listRewritten = rewriteCommaSeparatedHeaderList(node.text);
        if (listRewritten !== undefined) {
          replacements.push({
            start: node.getStart(sourceFile),
            end: node.getEnd(),
            text: `${quote}${listRewritten}${quote}`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return {
    changed: replacements.length > 0,
    content: applyReplacements(source, replacements),
    replacements: replacements.length,
    issues: [],
  };
}

function rewriteRetiredProjectRouteSegment(text: string): { rewritten: string; count: number } {
  let count = 0;
  let rewritten = text;
  const rules: ReadonlyArray<readonly [RegExp, string]> = [
    [/(\/v1\/projects\/[^/?#\s"'`]+)\/config\/auth(?=$|[/?#])/gu, "$1/auth/config"],
    [/(\/v1\/projects\/[^/?#\s"'`]+)\/config\/storage(?=$|[/?#])/gu, "$1/storage/config"],
    [/(\/v1\/projects\/[^/?#\s"'`]+)\/egress-policy(?=$|[/?#])/gu, "$1/egress-policies"],
    [/(\/v1\/projects\/[^/?#\s"'`]+)\/auth\/template(?=$|[/?#])/gu, "$1/auth/templates"],
    [/(\/v1\/projects\/[^/?#\s"'`]+)\/auth\/generate_link(?=$|[/?#])/gu, "$1/auth/users/generate-link"],
  ];
  for (const [pattern, replacement] of rules) {
    rewritten = rewritten.replace(pattern, (...args) => {
      count += 1;
      const prefix = String(args[1]);
      return replacement.replace("$1", prefix);
    });
  }
  return { rewritten, count };
}

function rewriteRetiredTemplateTailSegment(tailText: string): { rewritten: string; count: number } {
  let count = 0;
  let rewritten = tailText;
  const tailRules: ReadonlyArray<readonly [RegExp, string]> = [
    [/^\/config\/auth(?=$|[/?#])/u, "/auth/config"],
    [/^\/config\/storage(?=$|[/?#])/u, "/storage/config"],
    [/^\/egress-policy(?=$|[/?#])/u, "/egress-policies"],
    [/^\/auth\/template(?=$|[/?#])/u, "/auth/templates"],
    [/^\/auth\/generate_link(?=$|[/?#])/u, "/auth/users/generate-link"],
  ];
  for (const [pattern, replacement] of tailRules) {
    if (pattern.test(rewritten)) {
      count += 1;
      rewritten = rewritten.replace(pattern, replacement);
    }
  }
  return { rewritten, count };
}

export async function migrateRetiredControlPlaneRoutes(
  source: string,
  fileName: string,
): Promise<SourceMigrationResult> {
  if (!source.includes("/v1/projects/") && !source.includes("/v1/storage/")) {
    return { changed: false, content: source, replacements: 0, issues: [] };
  }
  const sourceFile = await ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const replacements: TextReplacement[] = [];
  const issues: SourceMigrationIssue[] = [];

  const inspectRouteDiagnostics = (text: string, node: ts.Node): void => {
    if (/\/v1\/projects\/[^\s"'`]*\/database\/sql(?:$|[/?#])/u.test(text)) {
      issues.push({
        code: "retired-database-sql-route",
        message:
          "Retired `/v1/projects/{ref}/database/sql` endpoint returns 410 Gone; migrate to `POST /v1/projects/{ref}/database/query` with explicit `mode: 'read' | 'migration' | 'admin'`.",
        file: fileName,
        line: lineOf(sourceFile, node),
      });
    }
    if (/\/v1\/storage\//u.test(text) && !/\/v1\/storage\/[^/?#\s"'`]+\/s3(?:$|[/?#])/u.test(text)) {
      issues.push({
        code: "retired-legacy-storage-prefix",
        message:
          "Retired non-S3 `/v1/storage/*` control-plane prefix returns 410 Gone; migrate to `/v1/projects/{ref}/storage/*`, `/v1/platform/storage/*`, or `/storage/v1/render/*`.",
        file: fileName,
        line: lineOf(sourceFile, node),
      });
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      inspectRouteDiagnostics(node.text, node);
      const { rewritten, count } = rewriteRetiredProjectRouteSegment(node.text);
      if (count > 0) {
        const raw = node.getText(sourceFile);
        const quote = raw[0]!;
        replacements.push({
          start: node.getStart(sourceFile),
          end: node.getEnd(),
          text: `${quote}${rewritten}${quote}`,
        });
      }
    } else if (ts.isTemplateExpression(node)) {
      const fullTemplateText = node.getText(sourceFile);
      inspectRouteDiagnostics(fullTemplateText.slice(1, -1), node);
      if (node.head.text.includes("/v1/projects/") || node.templateSpans.some((s) => s.literal.text.includes("/v1/projects/"))) {
        for (const span of node.templateSpans) {
          const lit = span.literal;
          const { rewritten, count } = rewriteRetiredTemplateTailSegment(lit.text);
          if (count > 0) {
            const rawLit = lit.getText(sourceFile);
            const prefixChar = rawLit[0]!; // `}`
            const suffixChars = ts.isTemplateMiddle(lit) ? "${" : "`";
            replacements.push({
              start: lit.getStart(sourceFile),
              end: lit.getEnd(),
              text: `${prefixChar}${rewritten}${suffixChars}`,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return {
    changed: replacements.length > 0,
    content: applyReplacements(source, replacements),
    replacements: replacements.length,
    issues,
  };
}

export const SUPACLOUD_MIGRATIONS: SupaCloudMigration[] = [
  {
    id: "route-response-to-responses",
    from: "0.11.0",
    to: "0.12.0",
    description: "Replace deprecated route response schemas with explicit HTTP status maps.",
    apply: migrateRouteResponse,
  },
  {
    id: "http-provider-entrypoint",
    from: "0.12.0",
    to: "0.13.0",
    description: "Move provider-only withInterceptors imports to the shared HTTP feature entry; reject ambiguous uses.",
    apply: migrateHttpProviderImports,
  },
  {
    id: "remove-deprecated-compiler-config",
    from: "0.13.0",
    to: "0.14.0",
    description: "Remove deprecated no-op typeSafety flags (SC9002) and flag databaseUrlEnv (SC9003) for explicit migration.",
    apply: migrateDeprecatedCompilerConfig,
  },
  {
    id: "migrate-elysia-host-target",
    from: "0.14.0",
    to: "0.15.0",
    description: "Remove retired hostTarget option (SC9004) and rewrite legacy Elysia imports to @supacloud/host.",
    apply: migrateElysiaHostTarget,
  },
  {
    id: "openapi-json-to-serializer",
    from: "0.15.0",
    to: "0.16.0",
    description: "Replace eager generated OPENAPI_JSON constant imports with on-demand serializeOpenApiDocument().",
    apply: migrateOpenApiJsonToSerializer,
  },
  {
    id: "canonical-project-ref-header",
    from: "0.16.0",
    to: "0.17.0",
    description: "Rewrite retired x-project-ref headers and CORS allowlists to canonical x-supacloud-project-ref.",
    apply: migrateCanonicalProjectRefHeader,
  },
  {
    id: "retired-control-plane-routes",
    from: "0.17.0",
    to: "0.18.0",
    description: "Rewrite 1-to-1 retired project config/auth/egress control-plane routes and flag /database/sql & non-S3 /v1/storage/* callers.",
    apply: migrateRetiredControlPlaneRoutes,
  },
];

async function writeAtomically(path: string, content: string): Promise<void> {
  const temporary = `${path}.supacloud-migrate-${process.pid}-${crypto.randomUUID()}`;
  try {
    await writeFile(temporary, content, "utf8");
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function migrateProject(options: MigrateProjectOptions): Promise<MigrateProjectResult> {
  const rootDir = resolve(options.rootDir);
  let migrations = SUPACLOUD_MIGRATIONS;
  const preflightIssues: SourceMigrationIssue[] = [];
  if (options.fromVersion !== undefined || options.toVersion !== undefined) {
    migrations = [];
    const checkpoints = new Set(SUPACLOUD_MIGRATIONS.flatMap(({ from, to }) => [from, to]));
    let current = options.fromVersion;
    if (!current || !options.toVersion || !checkpoints.has(current) || !checkpoints.has(options.toVersion)) {
      preflightIssues.push({
        code: "migration-version-unsupported", file: "package.json",
        message: `Supply both supported source-format checkpoints: ${[...checkpoints].join(", ")}`,
      });
    } else {
      const visited = new Set<string>();
      while (current !== options.toVersion) {
        const next = SUPACLOUD_MIGRATIONS.filter((migration) => migration.from === current);
        if (visited.has(current) || next.length !== 1 || !next[0]) {
          preflightIssues.push({
            code: "migration-path-unavailable", file: "package.json",
            message: `No unambiguous forward migration from ${current} to ${options.toVersion}`,
          });
          break;
        }
        visited.add(current);
        migrations.push(next[0]);
        current = next[0].to;
      }
    }
    if (preflightIssues.length === 0) {
      for (const message of await checkMigrationDependencies(rootDir)) {
        preflightIssues.push({ code: "migration-dependency-incompatible", file: "package.json", message });
      }
    }
    if (preflightIssues.length > 0) {
      return { write: options.write === true, migrations: [], files: [], changedFiles: [], issues: preflightIssues };
    }
  }
  const include = options.include ?? ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"];
  const files = (await ts.sys.readDirectory(rootDir, [".ts", ".tsx", ".mts", ".cts"], ["node_modules", "dist", "generated"], include))
    .sort();
  const results: MigrateFileResult[] = [];
  const issues: SourceMigrationIssue[] = [];
  const pendingWrites = new Map<string, string>();
  const sourceByPath = new Map<string, string>();
  const issueKeys = new Set<string>();

  const appendIssues = (items: readonly SourceMigrationIssue[]): void => {
    for (const issue of items) {
      const key = `${issue.code}:${issue.file}:${issue.line ?? 0}`;
      if (issueKeys.has(key)) continue;
      issueKeys.add(key);
      issues.push(issue);
    }
  };

  for (const filePath of files) {
    sourceByPath.set(resolve(filePath), await readFile(filePath, "utf8"));
  }
  const originalSources = new Map(sourceByPath);
  const writtenFiles = new Set<string>();

  for (const migration of migrations) {
    const projectResults = migration.id === "route-response-to-responses"
      ? (await migrateRouteResponseProject(files, rootDir, sourceByPath))
      : undefined;
    if (projectResults) appendIssues(projectResults.issues);

    for (const filePath of files) {
      const absoluteFile = resolve(filePath);
      const file = relative(rootDir, absoluteFile) || absoluteFile;
      const before = sourceByPath.get(absoluteFile);
      if (before === undefined) continue;
      // A project plan already resolved every included file. Missing entries are
      // unchanged, not a reason to re-run a context-free compiler per file.
      const result = projectResults
        ? projectResults.results.get(absoluteFile) ?? { changed: false, content: before, replacements: 0, issues: [] }
        : await migration.apply(before, file);
      sourceByPath.set(absoluteFile, result.content);
      if (result.changed && result.issues.length === 0) {
        pendingWrites.set(absoluteFile, result.content);
      }
      if (!projectResults) appendIssues(result.issues);
      if (result.changed || result.issues.length > 0) {
        results.push({
          file,
          changed: result.changed,
          replacements: result.replacements,
          issues: result.issues,
        });
      }
    }
  }

  if (options.write && issues.length === 0) {
    const written: string[] = [];
    try {
      for (const [path, content] of pendingWrites) {
        if (await readFile(path, "utf8") !== originalSources.get(path)) {
          throw new Error(`Source changed during migration: ${path}`);
        }
        await writeAtomically(path, content);
        written.push(path);
        writtenFiles.add(path);
      }
    } catch (error) {
      appendIssues([{ code: "migration-write-failed", file: rootDir, message: String(error) }]);
      for (const path of written.reverse()) {
        try {
          const original = originalSources.get(path);
          if (original === undefined || await readFile(path, "utf8") !== pendingWrites.get(path)) {
            throw new Error("File changed after migration; refusing to overwrite concurrent edits");
          }
          await writeAtomically(path, original);
          writtenFiles.delete(path);
        } catch (rollbackError) {
          appendIssues([{ code: "migration-rollback-failed", file: path, message: String(rollbackError) }]);
        }
      }
    }
  }

  const changedFiles = options.write && issues.length > 0
    ? [...writtenFiles].map((file) => relative(rootDir, file))
    : [...new Set(results.filter((result) => result.changed && result.issues.length === 0).map((result) => result.file))];

  return {
    write: options.write === true,
    migrations: migrations.map(({ id, from, to, description }) => ({ id, from, to, description })),
    files: results,
    changedFiles,
    issues,
  };
}

export { migrateRouteResponse };
