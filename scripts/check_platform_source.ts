import { existsSync, globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "../packages/compiler/src/typescript";

const SOURCE_EXTENSIONS = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const EXCLUDED_DIRECTORIES = new Set([
  ".svelte-kit", "dist", "generated", ".generated", "node_modules",
  "tests", "test", "__tests__", "fixtures", "__fixtures__",
]);

export const MAX_PRODUCTION_TS_LINES = 2000;
export const MAX_PRODUCTION_SVELTE_LINES = 800;

/**
 * Frozen non-increasing line-count ceilings for pre-existing legacy production
 * TypeScript files outside `packages/cli` (which has 0 allowlisted files > 2,000L).
 * No new file may be added here, and no listed ceiling may be raised.
 */
export const LEGACY_TS_LINE_CAP_RATCHET: Readonly<Record<string, number>> = Object.freeze({
  "packages/app/src/aspects.ts": 2390,
  "packages/compiler/src/analyze-controller.ts": 2139,
  "packages/compiler/src/analyze-helpers.ts": 2997,
  "packages/compiler/src/analyze.ts": 2561,
  "packages/compiler/src/architecture-governance.ts": 3030,
  "packages/compiler/src/config.ts": 2608,
  "packages/compiler/src/default-aspects.ts": 2662,
  "packages/compiler/src/governance-ratchet.ts": 3054,
  "packages/compiler/src/response-serializer-aot.ts": 2018,
  "packages/compiler/src/route-schema-aot.ts": 2711,
  "packages/compiler/src/standalone-binary.ts": 2006,
  "packages/compiler/src/types.ts": 2024,
  "packages/compiler/src/validate.ts": 2017,
  "packages/db/src/policy-rls.ts": 2231,
  "packages/db/src/rebac-codegen.ts": 3526,
  "packages/edge-runtime/server.ts": 2475,
  "packages/edge-runtime/worker-pool.ts": 2276,
  "packages/host/src/bun-native-core.ts": 2541,
  "packages/host/src/bun-native.ts": 2298,
  "packages/host/src/model-host.ts": 2172,
  "packages/supacloud-js/src/index.ts": 2310,
});

export interface PlatformSourceFinding {
  file: string;
  line: number;
  column: number;
  kind: "explicit-any" | "type-suppression" | "line-cap";
  text: string;
}

function sourceFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of globSync("**/*", {
    cwd: directory,
    withFileTypes: true,
    exclude: (dirent) => dirent.isDirectory() && EXCLUDED_DIRECTORIES.has(dirent.name),
  })) {
    if (!entry.isFile()) continue;
    const path = resolve(entry.parentPath, entry.name);
    if (SOURCE_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf(".")))) {
      if (!/(?:^|[._-])(test|spec)(?:[._-]|$)/u.test(entry.name)) files.push(path);
    } else if (entry.name.endsWith(".svelte")) {
      files.push(path);
    }
  }
  return files.sort();
}

function countLines(source: string): number {
  if (source.length === 0) return 0;
  const trimmed = source.endsWith("\n") ? source.slice(0, -1) : source;
  return trimmed.split("\n").length;
}

function lineAndColumn(source: string, position: number): { line: number; column: number } {
  const before = source.slice(0, position);
  const lineStart = before.lastIndexOf("\n") + 1;
  return {
    line: before.split("\n").length,
    column: position - lineStart + 1,
  };
}

async function scanTypeScript(
  root: string,
  file: string,
  sourceText: string,
  displaySource = sourceText,
  sourceOffset = 0,
): Promise<PlatformSourceFinding[]> {
  const source = (await ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true));
  const findings: PlatformSourceFinding[] = [];
  const comments = new Set<number>();
  const report = (position: number, kind: PlatformSourceFinding["kind"], text: string): void => {
    const location = lineAndColumn(displaySource, sourceOffset + position);
    findings.push({ file: relative(root, file).replaceAll("\\", "/"), ...location, kind, text });
  };
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      report(node.getStart(source), "explicit-any", "explicit any is forbidden in platform production source");
    }
    for (const range of [
      ...ts.getLeadingCommentRanges(sourceText, node.pos) ?? [],
      ...ts.getTrailingCommentRanges(sourceText, node.end) ?? [],
    ]) {
      if (comments.has(range.pos)) continue;
      comments.add(range.pos);
      const text = sourceText.slice(range.pos, range.end);
      const directive = file.includes(".typecheck.")
        ? /@ts-(?:ignore|nocheck)\b/u
        : /@ts-(?:ignore|nocheck|expect-error)\b/u;
      const match = directive.exec(text);
      if (match) report(range.pos + match.index, "type-suppression", "production type-checking suppressions are forbidden");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

export function checkProductionLineCap(
  relFile: string,
  lineCount: number,
  ratchet: Readonly<Record<string, number>> = LEGACY_TS_LINE_CAP_RATCHET,
): PlatformSourceFinding | undefined {
  if (relFile.endsWith(".svelte")) {
    if (lineCount > MAX_PRODUCTION_SVELTE_LINES) {
      return {
        file: relFile,
        line: lineCount,
        column: 1,
        kind: "line-cap",
        text: `production Svelte file has ${lineCount} lines, exceeding the ${MAX_PRODUCTION_SVELTE_LINES}-line ceiling`,
      };
    }
    return undefined;
  }
  if (relFile.endsWith(".d.ts")) return undefined;
  const legacyCap = Object.hasOwn(ratchet, relFile) ? ratchet[relFile] : undefined;
  const ceiling = legacyCap ?? MAX_PRODUCTION_TS_LINES;
  if (lineCount > ceiling) {
    return {
      file: relFile,
      line: lineCount,
      column: 1,
      kind: "line-cap",
      text: legacyCap !== undefined
        ? `legacy ratcheted production file grew to ${lineCount} lines (ratchet ceiling: ${ceiling})`
        : `production source file has ${lineCount} lines, exceeding the ${MAX_PRODUCTION_TS_LINES}-line ceiling`,
    };
  }
  return undefined;
}

async function scanFile(
  root: string,
  file: string,
  ratchet: Readonly<Record<string, number>>,
): Promise<PlatformSourceFinding[]> {
  const source = readFileSync(file, "utf8");
  const relFile = relative(root, file).replaceAll("\\", "/");
  const findings: PlatformSourceFinding[] = [];
  const capFinding = checkProductionLineCap(relFile, countLines(source), ratchet);
  if (capFinding) {
    findings.push(capFinding);
  }
  if (file.endsWith(".svelte")) {
    const require = createRequire(new URL("../packages/web-console/package.json", import.meta.url));
    const compiler: unknown = require("svelte/compiler");
    if (!isRecord(compiler) || typeof compiler["parse"] !== "function") throw new Error("Svelte compiler is required");
    const ast: unknown = compiler["parse"](source, { modern: true });
    const seen = new Set<object>();
    const visit = (node: unknown): void => {
      if (node === null || typeof node !== "object" || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const child of node) visit(child);
        return;
      }
      if (!isRecord(node)) return;
      if (node["type"] === "TSAnyKeyword" && typeof node["start"] === "number") {
        findings.push({
          file: relFile, ...lineAndColumn(source, node["start"]),
          kind: "explicit-any", text: "explicit any is forbidden in platform production source",
        });
      }
      if ((node["type"] === "Line" || node["type"] === "Block" || node["type"] === "Comment")
        && typeof node["value"] === "string" && typeof node["start"] === "number") {
        const match = /@ts-(?:ignore|nocheck|expect-error)\b/u.exec(node["value"]);
        if (match) findings.push({
          file: relFile, ...lineAndColumn(source, node["start"]),
          kind: "type-suppression", text: "production type-checking suppressions are forbidden",
        });
      }
      for (const child of Object.values(node)) visit(child);
    };
    visit(ast);
  } else {
    findings.push(...(await scanTypeScript(root, file, source)));
  }

  return findings;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function scanPlatformSource(
  root: string,
  ratchet: Readonly<Record<string, number>> = LEGACY_TS_LINE_CAP_RATCHET,
): Promise<PlatformSourceFinding[]> {
  const packageRoot = resolve(root, "packages");
  const directories = existsSync(packageRoot)
    ? globSync("*", { cwd: packageRoot, withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(packageRoot, entry.name))
    : [];
  directories.push(resolve(root, "scripts"));
  return (await ts.asyncFlatMap(directories, async (directory) =>
    (await ts.asyncFlatMap(sourceFiles(directory), async (file) => (await scanFile(root, file, ratchet))))));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dir, "..");
  const findings = (await scanPlatformSource(root));
  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`${finding.file}:${finding.line}:${finding.column}: ${finding.text}`);
    }
    process.exitCode = 1;
  } else {
    console.log("Platform production source contains no explicit any, type-checking suppressions, or line-cap violations.");
  }
}
