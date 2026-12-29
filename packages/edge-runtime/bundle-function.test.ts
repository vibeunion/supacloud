import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertZeroEvalBundledFunction,
  executeBundleFunction,
  parseBundleFunctionArgs,
} from "./bundle-function";
import { parseEdgeRuntimeCli } from "./cli";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("edge-runtime bundle-function subcommand", () => {
  test("parses CLI arguments and bundles TypeScript entrypoint with macros disabled and env unfolded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "supacloud-edge-bundle-"));
    tempDirs.push(dir);
    const entry = join(dir, "index.ts");
    const outdir = join(dir, "dist");
    writeFileSync(
      entry,
      [
        "// Migrated from Deno.serve to standard WinterCG Fetch",
        "const helper = (name: string): string => `hello:${name}:${process.env.NODE_ENV ?? 'unset'}`;",
        "export default {",
        "  async fetch(req: Request): Promise<Response> {",
        "    setTimeout(() => {}, 10);",
        "    return new Response(helper(new URL(req.url).pathname));",
        "  },",
        "};",
      ].join("\n"),
      "utf8",
    );

    const cliCmd = parseEdgeRuntimeCli([
      "bundle-function",
      "--entrypoint",
      entry,
      "--outdir",
      outdir,
    ]);
    expect(cliCmd.kind).toBe("bundle-function");

    const parsed = parseBundleFunctionArgs(["--entrypoint", entry, "--outdir", outdir]);
    if (!parsed.ok) throw new Error(parsed.message);
    const receipt = await executeBundleFunction(parsed.options);
    expect(receipt.ok).toBe(true);
    expect(receipt.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.sizeBytes).toBeGreaterThan(32);

    const bundled = readFileSync(receipt.artifactPath, "utf8");
    expect(bundled).toContain("process.env.NODE_ENV");
  });

  test("rejects removed Deno.* globals and missing required CLI flags", async () => {
    expect(parseBundleFunctionArgs(["--entrypoint", "a.ts"]).ok).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "supacloud-edge-deno-"));
    tempDirs.push(dir);
    const entry = join(dir, "deno.ts");
    writeFileSync(entry, "Deno.serve(() => new Response('legacy'));", "utf8");

    await expect(
      executeBundleFunction({
        entrypoint: entry,
        outdir: join(dir, "out"),
        minify: false,
        externals: [],
      }),
    ).rejects.toThrow("Deno.*");
  });

  test("enforces zero-eval unconditionally and rejects --legacy-allow-eval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "supacloud-edge-zero-eval-"));
    tempDirs.push(dir);
    const entry = join(dir, "eval.ts");
    writeFileSync(
      entry,
      'const dyn = new Function("x", "return x + 1");\nexport default { fetch: () => new Response(String(dyn(2))) };\n',
      "utf8",
    );

    const parsedDefault = parseBundleFunctionArgs([
      "--entrypoint",
      entry,
      "--outdir",
      join(dir, "out-default"),
    ]);
    expect(parsedDefault.ok).toBe(true);
    if (!parsedDefault.ok) throw new Error(parsedDefault.message);

    await expect(executeBundleFunction(parsedDefault.options)).rejects.toThrow(/Function/);

    const parsedLegacy = parseBundleFunctionArgs([
      "--entrypoint",
      entry,
      "--outdir",
      join(dir, "out-legacy"),
      "--legacy-allow-eval",
    ]);
    expect(parsedLegacy.ok).toBe(false);
  });

  test("acorn AST verifier rejects regex-after-paren eval bypass, string timers, computed global eval/Function, and function constructor escapes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "supacloud-edge-ast-zero-eval-"));
    tempDirs.push(dir);

    const forbiddenSnippets: Array<{ name: string; source: string; expected: RegExp }> = [
      {
        name: "regex-paren-eval",
        source:
          'export default { fetch(req: Request) { const x = req.url.length > 0; const payload = "1+1"; if (x) /"/; const out = eval(payload); /"/; return new Response(String(out)); } };',
        expected: /eval/,
      },
      {
        name: "string-settimeout",
        source:
          'export default { fetch() { setTimeout("1+1", 0); return new Response("ok"); } };',
        expected: /eval/,
      },
      {
        name: "window-computed-eval",
        source:
          'export default { fetch() { const out = (window as unknown as Record<string, (s: string) => unknown>)["eval"]("1"); return new Response(String(out)); } };',
        expected: /eval/,
      },
      {
        name: "async-constructor",
        source:
          'export default { fetch() { const fn = (async () => {}).constructor("return 1"); return new Response(String(fn)); } };',
        expected: /Function/,
      },
      {
        name: "generator-constructor",
        source:
          'export default { fetch() { const fn = (function* () {}).constructor("yield 1"); return new Response(String(fn)); } };',
        expected: /Function/,
      },
      {
        name: "reflect-construct-function",
        source:
          'export default { fetch() { const fn = Reflect.construct(Function, ["return 1"]); return new Response(String(fn())); } };',
        expected: /Function/,
      },
    ];

    for (const item of forbiddenSnippets) {
      const entry = join(dir, `${item.name}.ts`);
      writeFileSync(entry, item.source, "utf8");
      await expect(
        executeBundleFunction({
          entrypoint: entry,
          outdir: join(dir, `out-${item.name}`),
          minify: false,
          externals: [],
        }),
      ).rejects.toThrow(item.expected);
    }

    await expect(
      assertZeroEvalBundledFunction('export function run(x, payload) { if (x) /"/; eval(payload); /"/; }'),
    ).rejects.toThrow(/eval/);
    await expect(
      assertZeroEvalBundledFunction('setTimeout("1+1", 0);'),
    ).rejects.toThrow(/eval/);
    await expect(
      assertZeroEvalBundledFunction('window["eval"]("1");'),
    ).rejects.toThrow(/eval/);
    await expect(
      assertZeroEvalBundledFunction('import("node:fs");'),
    ).rejects.toThrow(/dynamic import/);
    await expect(
      assertZeroEvalBundledFunction('import vm from "node:vm"; export default vm;'),
    ).rejects.toThrow(/vm or native addon/);
    await expect(
      assertZeroEvalBundledFunction('export const adapter = ElysiaAdapter;'),
    ).rejects.toThrow(/ElysiaAdapter/);
  });
});
