import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, resolve } from "node:path";
import * as ts from "../packages/db/src/typescript";

type ExportKind = "type" | "value" | "both";

export interface PublicApiExport {
  name: string;
  kind: ExportKind;
  signature: string;
}

export interface PublicApiSnapshot {
  format: 2;
  package: string;
  entrypoint: string;
  exports: PublicApiExport[];
}

export interface ApiTarget {
  packageName: string;
  source: string;
  snapshot: string;
}

interface TargetPrerequisites {
  readonly upstream: readonly string[];
  readonly installed: readonly string[];
}

const ROOT = resolve(import.meta.dir, "..");
const TARGETS: ApiTarget[] = [
  {
    packageName: "@supacloud/app",
    source: resolve(ROOT, "packages/app/src/index.ts"),
    snapshot: resolve(ROOT, "packages/app/public-api.json"),
  },
  {
    packageName: "@supacloud/compiler",
    source: resolve(ROOT, "packages/compiler/src/index.ts"),
    snapshot: resolve(ROOT, "packages/compiler/public-api.json"),
  },
  {
    packageName: "@supacloud/host",
    source: resolve(ROOT, "packages/host/src/index.ts"),
    snapshot: resolve(ROOT, "packages/host/public-api.json"),
  },
];

const TARGET_PREREQUISITES: Readonly<Record<string, TargetPrerequisites>> = {
  "@supacloud/app": {
    upstream: ["packages/contracts/dist/index.d.mts"],
    installed: [
      "packages/app/node_modules/typebox/package.json",
      "packages/app/node_modules/@supacloud/contracts/dist/index.d.mts",
    ],
  },
  "@supacloud/compiler": {
    upstream: [
      "packages/contracts/dist/index.d.mts",
      "packages/db/dist/index.d.ts",
      "packages/delivery/src/index.ts",
    ],
    installed: [
      "packages/compiler/node_modules/typebox/package.json",
      "packages/compiler/node_modules/@supacloud/db/dist/index.d.ts",
      "packages/compiler/node_modules/@supacloud/delivery/src/index.ts",
    ],
  },
  "@supacloud/host": {
    upstream: [
      "packages/contracts/dist/index.d.mts",
      "packages/commands/dist/index.d.ts",
      "packages/app/dist/index.d.ts",
      "packages/app/dist/core.js",
    ],
    installed: [
      "packages/host/node_modules/typebox/package.json",
      "packages/host/node_modules/effect/package.json",
      "packages/host/node_modules/jose/package.json",
      "packages/host/node_modules/@supacloud/contracts/dist/index.d.mts",
      "packages/host/node_modules/@supacloud/commands/dist/index.d.ts",
      "packages/host/node_modules/@supacloud/app/dist/index.d.ts",
      "packages/host/node_modules/@supacloud/app/dist/core.js",
    ],
  },
};

export function ensureTargetPrepared(target: ApiTarget): void {
  const prerequisites = TARGET_PREREQUISITES[target.packageName];
  if (!prerequisites) return;
  const packageDir = dirname(target.snapshot);
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env["PATH"] ?? ""}`,
  };
  const needsUpstream = prerequisites.upstream.some((relPath) => !existsSync(resolve(ROOT, relPath)));
  if (needsUpstream) {
    const prepare = spawnSync(
      "node",
      [resolve(ROOT, "scripts/workspace/prepare.mjs"), basename(packageDir)],
      { cwd: ROOT, env: childEnv, stdio: "inherit" },
    );
    if (prepare.error) throw prepare.error;
    if (prepare.status !== 0) {
      throw new Error(`Failed to prepare upstream workspace dependencies for ${target.packageName}`);
    }
  }
  const needsInstall = needsUpstream || prerequisites.installed.some((relPath) => !existsSync(resolve(ROOT, relPath)));
  if (needsInstall) {
    const install = spawnSync(
      process.execPath,
      ["install", "--force", "--ignore-scripts", "--frozen-lockfile"],
      { cwd: packageDir, env: childEnv, stdio: "inherit" },
    );
    if (install.error) throw install.error;
    if (install.status !== 0) {
      throw new Error(`Failed to install locked dependencies for ${target.packageName}`);
    }
  }
}

const TRANSPILE_OPTIONS: ts.TranspileOptions = {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    declaration: true,
    emitDeclarationOnly: true,
    removeComments: true,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isExportKind(value: unknown): value is ExportKind {
  return value === "type" || value === "value" || value === "both";
}

function parseSnapshot(value: unknown, path: string): PublicApiSnapshot {
  if (!isRecord(value) || value["format"] !== 2 || typeof value["package"] !== "string" ||
    value["entrypoint"] !== "." || !Array.isArray(value["exports"])) {
    throw new Error(`Invalid public API snapshot format: ${path}`);
  }

  const exports: PublicApiExport[] = [];
  for (const item of value["exports"]) {
    if (!isRecord(item) || typeof item["name"] !== "string" || !isExportKind(item["kind"]) ||
      typeof item["signature"] !== "string") {
      throw new Error(`Invalid public API export entry in snapshot: ${path}`);
    }
    exports.push({ name: item["name"], kind: item["kind"], signature: item["signature"] });
  }
  return { format: 2, package: value["package"], entrypoint: ".", exports };
}

async function packageProgram(target: ApiTarget): Promise<ts.Program> {
  const configPath = ts.findConfigFile(dirname(target.source), ts.sys.fileExists);
  if (!configPath) throw new Error(`Cannot find tsconfig for ${target.packageName}: ${target.source}`);

  const configDiagnostics: ts.Diagnostic[] = [];
  const configHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic: ts.Diagnostic): void => {
      configDiagnostics.push(diagnostic);
    },
  } satisfies Parameters<typeof ts.getParsedCommandLineOfConfigFile>[2];
  const parsed = (await ts.getParsedCommandLineOfConfigFile(configPath, {}, configHost));
  if (!parsed || configDiagnostics.length > 0 || parsed.errors.length > 0) {
    const diagnostics = [...configDiagnostics, ...(parsed?.errors ?? [])]
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    throw new Error(`Cannot parse ${configPath}: ${diagnostics.join("\n")}`);
  }

  const rootNames = parsed.fileNames.some(file => file === target.source)
    ? parsed.fileNames
    : [...parsed.fileNames, target.source];
  return (await ts.createProgram(rootNames, { ...parsed.options, noEmit: true }, {
    cwd: dirname(configPath),
    ...(parsed.projectReferences === undefined ? {} : { projectReferences: parsed.projectReferences }),
  }));
}

function symbolKind(symbol: ts.Symbol): ExportKind {
  const value = Boolean(symbol.flags & ts.SymbolFlags.Value);
  const type = Boolean(symbol.flags & ts.SymbolFlags.Type);
  if (value && type) return "both";
  if (type) return "type";
  return "value";
}

async function declarationSignature(symbol: ts.Symbol, checker: ts.TypeChecker): Promise<string> {
  const declarations = (await ts.declarationsOf(symbol));
  const signatures = (await ts.asyncMap(declarations, async (declaration) => {
    try {
      const sourceFile = declaration.getSourceFile();
      const source = ts.isVariableDeclaration(declaration)
        ? declaration.parent.parent.getText(sourceFile)
        : declaration.getText(sourceFile);
      return (await ts.transpileDeclaration(source, TRANSPILE_OPTIONS)).outputText.trim().replaceAll("\r\n", "\n");
    } catch {
      const type = (await checker.getTypeOfSymbolAtLocation(symbol, declaration));
      return (await checker.typeToString(type, declaration, ts.TypeFormatFlags.NoTruncation));
    }
  })).filter((signature) => signature.length > 0);

  return [...new Set(signatures)].sort().join("\n");
}

function rejectExportStars(sourceFile: ts.SourceFile): void {
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement) && !statement.exportClause) {
      throw new Error("Public API snapshots require explicit exports; export * is not supported");
    }
  }
}

export function compareSnapshot(expected: PublicApiSnapshot, actual: PublicApiSnapshot): string[] {
  const changes: string[] = [];
  if (expected.format !== actual.format) changes.push(`snapshot format: ${expected.format} -> ${actual.format}`);
  if (expected.package !== actual.package) changes.push(`package: ${expected.package} -> ${actual.package}`);
  if (expected.entrypoint !== actual.entrypoint) changes.push(`entrypoint: ${expected.entrypoint} -> ${actual.entrypoint}`);

  const expectedByName = new Map(expected.exports.map((entry) => [entry.name, entry]));
  const actualByName = new Map(actual.exports.map((entry) => [entry.name, entry]));
  for (const [name, actualEntry] of actualByName) {
    const expectedEntry = expectedByName.get(name);
    if (!expectedEntry) {
      changes.push(`added ${name} (${actualEntry.kind})`);
    } else if (expectedEntry.kind !== actualEntry.kind) {
      changes.push(`changed ${name}: kind ${expectedEntry.kind} -> ${actualEntry.kind}`);
    } else if (expectedEntry.signature !== actualEntry.signature) {
      changes.push(`changed ${name}: public declaration signature`);
    }
  }
  for (const [name, expectedEntry] of expectedByName) {
    if (!actualByName.has(name)) changes.push(`removed ${name} (${expectedEntry.kind})`);
  }
  return changes.sort();
}

export async function collectPublicApi(target: ApiTarget): Promise<PublicApiSnapshot> {
  await using program = (await packageProgram(target));
  const sourceFile = program.getSourceFile(target.source);
  if (!sourceFile) throw new Error(`Cannot load public API entrypoint: ${target.source}`);
  rejectExportStars(sourceFile);

  const checker = program.getTypeChecker();
  const moduleSymbol = (await checker.getSymbolAtLocation(sourceFile));
  if (!moduleSymbol) throw new Error(`Cannot resolve public API module: ${target.source}`);

  const exports = (await ts.asyncMap((await checker.getExportsOfModule(moduleSymbol)), async (exportSymbol): Promise<PublicApiExport> => {
      const resolved = exportSymbol.flags & ts.SymbolFlags.Alias
        ? (await checker.getAliasedSymbol(exportSymbol))
        : exportSymbol;
      const signature = (await declarationSignature(resolved, checker));
      // Missing dependency declarations resolve aliases to an unknown symbol.
      // Never turn that incomplete graph into an approved empty API signature.
      if (!resolved.declarations?.length || !signature) {
        throw new Error(`Cannot resolve public API export ${exportSymbol.name} in ${target.packageName}; build/install its dependencies before generating snapshots`);
      }
      return {
        name: exportSymbol.name,
        kind: symbolKind(resolved),
        signature,
      };
    }))
    .sort((left, right) => left.name.localeCompare(right.name));

  return { format: 2, package: target.packageName, entrypoint: ".", exports };
}

async function readSnapshot(path: string): Promise<PublicApiSnapshot> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error(`Missing or invalid public API snapshot: ${path}`);
  }
  return parseSnapshot(value, path);
}

function snapshotText(snapshot: PublicApiSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

async function main(): Promise<void> {
  const update = process.argv.includes("--update");
  for (const target of TARGETS) {
    ensureTargetPrepared(target);
    const actual = await collectPublicApi(target);
    if (update) {
      await writeFile(target.snapshot, snapshotText(actual), "utf8");
      console.log(`updated ${target.snapshot}`);
      continue;
    }
    const expected = await readSnapshot(target.snapshot);
    const changes = compareSnapshot(expected, actual);
    if (changes.length > 0) {
      throw new Error([
        `${target.packageName} public API changed. Review the change, then run:`,
        `  bun scripts/check_public_api.ts --update`,
        ...changes.map((change) => `  - ${change}`),
      ].join("\n"));
    }
    console.log(`ok ${target.packageName}: ${actual.exports.length} exported symbols`);
  }
}

if (import.meta.main) await main();
