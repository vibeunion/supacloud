import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleEdgeFunctionArtifact, sanitizeAndVerifyEdgeBundle } from "./edge-bundle";

describe("@supacloud/compiler Edge Runtime bundler", () => {
  test("stubs node:module, pg, file-type, and @noble/hashes/cryptoNode cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "compiler-edge-bundle-"));
    try {
      await writeFile(
        join(dir, "index.ts"),
        [
          'import { createRequire } from "node:module";',
          'import pg from "pg";',
          'import { fileTypeFromBlob } from "file-type";',
          'import webcrypto from "@noble/hashes/cryptoNode.js";',
          "export default {",
          "  async fetch() {",
          "    const mime = await fileTypeFromBlob(new Blob([]));",
          "    return new Response(JSON.stringify({",
          "      reqType: typeof createRequire,",
          "      tsOid: pg.types.builtins.TIMESTAMP,",
          "      hasSubtle: Boolean(webcrypto?.subtle),",
          "      mime: mime ?? null,",
          "    }));",
          "  },",
          "};",
        ].join("\n"),
        "utf8",
      );

      const outfile = join(dir, "dist/function.js");
      const artifact = await bundleEdgeFunctionArtifact({
        entrypoint: "index.ts",
        cwd: dir,
        slug: "test-edge-fn",
        minify: false,
        outfile,
      });

      expect(artifact.bytes).toBeGreaterThan(50);
      expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(artifact.code).not.toContain('from "node:module"');
      expect(artifact.code).not.toContain("import.meta.require");
      expect(await readFile(outfile, "utf8")).toBe(artifact.code);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("neutralizes inert Bun __require declaration while rejecting active __require calls or dynamic imports", () => {
    const cleaned = sanitizeAndVerifyEdgeBundle(
      'var __require = import.meta.require;\nexport default { fetch: () => new Response("ok") };\n',
      "inert-cjs",
    );
    expect(cleaned).toContain("var __require = undefined;");
    expect(() =>
      sanitizeAndVerifyEdgeBundle('const mod = __require("fs");\nexport default mod;', "active-require"),
    ).toThrow(/native module loader/);
    expect(() =>
      sanitizeAndVerifyEdgeBundle('export const load = (x) => import(x);', "dyn-import"),
    ).toThrow(/dynamic import/);
  });
});
