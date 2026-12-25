import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const STATIC_LIBPG_IMPORT_RE = /^\s*import\s+(?!type\b)[\s\S]*?\sfrom\s+["']libpg-query["']/m;
const STATIC_LIBPG_SIDE_EFFECT_RE = /^\s*import\s+["']libpg-query["']/m;

test("packages/db runtime sources never statically import libpg-query", () => {
  const srcDir = join(import.meta.dir);
  const offenders: string[] = [];

  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
      continue;
    }
    const content = readFileSync(join(srcDir, entry.name), "utf8");
    if (STATIC_LIBPG_IMPORT_RE.test(content) || STATIC_LIBPG_SIDE_EFFECT_RE.test(content)) {
      offenders.push(`src/${entry.name}`);
    }
  }

  expect(offenders).toEqual([]);
});

test("built dist/index.js does not contain a top-level static libpg-query import", () => {
  const distIndex = join(import.meta.dir, "..", "dist", "index.js");
  if (!existsSync(distIndex)) return;

  const content = readFileSync(distIndex, "utf8");
  expect(STATIC_LIBPG_IMPORT_RE.test(content)).toBe(false);
  expect(STATIC_LIBPG_SIDE_EFFECT_RE.test(content)).toBe(false);
});
