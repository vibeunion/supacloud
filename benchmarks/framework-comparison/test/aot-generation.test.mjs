import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const benchRoot = resolve(testDir, "..");
const compilerDist = resolve(benchRoot, "../../packages/compiler/dist/index.js");
const dbTypescriptDist = resolve(benchRoot, "../../packages/db/dist/typescript.js");

test("generate.mjs emits zero-Elysia static TypeBox Code() AOT route validators", {
  skip: !existsSync(compilerDist) || !existsSync(dbTypescriptDist)
    ? "workspace compiler/db dist not built yet"
    : false,
}, async () => {
  await exec(process.execPath, [resolve(benchRoot, "generate.mjs")], {
    cwd: benchRoot,
    timeout: 30_000,
  });
  const generated = await readFile(resolve(benchRoot, "generated/application.ts"), "utf8");
  assert.match(generated, /function __aotValidate_Params\(/);
  assert.match(generated, /function __aotValidate_Body\(/);
  assert.match(generated, /validators:\s*\{\s*params:\s*__aotValidate_Params\s*\}/);
  assert.match(generated, /validators:\s*\{\s*body:\s*__aotValidate_Body\s*\}/);
  assert.doesNotMatch(generated, /from\s+["']elysia["']/);
  assert.doesNotMatch(generated, /\bnew\s+Function\b/);
});
