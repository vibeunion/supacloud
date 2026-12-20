import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeBundleFunction, parseBundleFunctionArgs } from "./bundle-function";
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
        "const helper = (name: string): string => `hello:${name}:${process.env.NODE_ENV ?? 'unset'}`;",
        "export default {",
        "  async fetch(req: Request): Promise<Response> {",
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
});
