import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Bun's SQL driver derives the PostgreSQL type of a bound parameter from an
 * explicit cast. `$1::jsonb` therefore makes the parameter a jsonb parameter,
 * and the driver JSON-encodes whatever value it is handed. Passing an already
 * serialized string stores a JSON *string* instead of a JSON object.
 *
 * Production code must bind the serialized value as text so the database parses
 * it exactly once: `${JSON.stringify(value)}::text::jsonb`. The convention is
 * implemented in `task-output.service.ts` and `pgmq.service.ts`, and pinned by
 * `packages/management-api/tests/unit/pgmq-message-encoding.test.ts`.
 *
 * A call site that really needs the driver's jsonb encoding (a plain object
 * binding, or a test that asserts the broken encoding) opts out with a
 * `jsonb-param-ok` comment on the same or the previous line.
 */

export interface JsonbBindingFinding {
  file: string;
  line: number;
  reason: string;
  text: string;
}

const SOURCE_EXTENSIONS = new Set([".ts", ".mts", ".cts"]);
const EXCLUDED_DIRECTORIES = new Set([
  "__fixtures__", "__tests__", "dist", "fixtures", "generated", "node_modules", "test", "tests",
]);
const SUPPRESSION_MARKER = "jsonb-param-ok";

function isTestFile(name: string): boolean {
  return /(?:^|[._-])(?:test|spec)(?:[._-]|$)/u.test(name);
}

function sourceFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRECTORIES.has(entry.name)) files.push(...sourceFiles(path));
      continue;
    }
    if (!entry.isFile() || isTestFile(entry.name)) continue;
    const extension = entry.name.slice(entry.name.lastIndexOf("."));
    if (SOURCE_EXTENSIONS.has(extension)) files.push(path);
  }
  return files.sort();
}

function interpolationEnd(source: string, start: number): number {
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function lineOf(source: string, position: number): { number: number; start: number; end: number } {
  const start = source.lastIndexOf("\n", position) + 1;
  const nextBreak = source.indexOf("\n", position);
  return { number: source.slice(0, position).split("\n").length, start, end: nextBreak < 0 ? source.length : nextBreak };
}

export function scanJsonbBindings(source: string, file: string): JsonbBindingFinding[] {
  const findings: JsonbBindingFinding[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const open = source.indexOf("${", cursor);
    if (open < 0) break;
    const end = interpolationEnd(source, open + 1);
    if (end < 0) break;
    cursor = end + 1;
    const expression = source.slice(open + 2, end);
    const cast = source.slice(end + 1, end + 7);
    if (!cast.startsWith("::json")) continue;
    if (!expression.includes("JSON.stringify")) continue;
    const current = lineOf(source, open);
    const context = source.slice(Math.max(0, current.start - 480), current.end);
    if (context.includes(SUPPRESSION_MARKER)) continue;
    findings.push({
      file,
      line: current.number,
      reason: "a serialized JSON string bound with a bare json/jsonb cast is encoded twice; bind it as text first",
      text: source.slice(current.start, current.end).trim(),
    });
  }
  return findings;
}

export function scanProjectJsonbBindings(root: string): JsonbBindingFinding[] {
  const packages = resolve(root, "packages");
  if (!existsSync(packages)) return [];
  const findings: JsonbBindingFinding[] = [];
  for (const file of sourceFiles(packages)) {
    findings.push(...scanJsonbBindings(readFileSync(file, "utf8"), relative(root, file)));
  }
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dir, "..");
  const findings = scanProjectJsonbBindings(root);
  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`${finding.file}:${finding.line}: ${finding.reason}\n  ${finding.text}`);
    }
    console.error(`\n${findings.length} jsonb binding(s) need \`::text::jsonb\` or a \`${SUPPRESSION_MARKER}\` note.`);
    process.exitCode = 1;
  } else {
    console.log("No serialized JSON string is bound directly to a json/jsonb parameter.");
  }
}