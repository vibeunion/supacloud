import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function staticLibpgImports(source: string, loader: "ts" | "js"): string[] {
  const transpiler = new Bun.Transpiler({ loader });
  return transpiler
    .scanImports(source.replace(/^#![^\n]*\r?\n/, ""))
    .filter((entry) => entry.path === "libpg-query" || entry.path.startsWith("libpg-query/"))
    .filter((entry) => entry.kind !== "dynamic-import")
    .map((entry) => entry.kind);
}

test("packages/db runtime sources never statically import libpg-query", () => {
  const srcDir = join(import.meta.dir);
  const offenders: string[] = [];

  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
      continue;
    }
    const content = readFileSync(join(srcDir, entry.name), "utf8");
    if (staticLibpgImports(content, "ts").length > 0) {
      offenders.push(`src/${entry.name}`);
    }
  }

  expect(offenders).toEqual([]);
});

test("built dist/index.js does not contain a top-level static libpg-query import", () => {
  const distIndex = join(import.meta.dir, "..", "dist", "index.js");
  if (!existsSync(distIndex)) return;

  expect(staticLibpgImports(readFileSync(distIndex, "utf8"), "js")).toEqual([]);
});
