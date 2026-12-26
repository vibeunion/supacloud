import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleEdgeFunctionArtifact, sanitizeAndVerifyEdgeBundle } from "./edge-bundle";
import { CURRENT_EDGE_RUNTIME_COMPAT_EPOCH } from "./runtime-compat";

describe("@supacloud/compiler Edge Runtime bundler", () => {
  test("stubs node:module, pg, file-type, and @noble/hashes/cryptoNode cleanly and stamps default compat epoch", async () => {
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
      expect(artifact.runtimeCompat).toEqual({
        compat_epoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
      });
      expect(artifact.resolvedCompatFlags).toEqual({
        strictFetchRedirectError: true,
        strictFetchCacheMode: true,
        strictResponseType: true,
      });
      expect(artifact.code).not.toContain('from "node:module"');
      expect(artifact.code).not.toContain("import.meta.require");
      expect(await readFile(outfile, "utf8")).toBe(artifact.code);

      const cacheOptOutArtifact = await bundleEdgeFunctionArtifact({
        entrypoint: "index.ts",
        cwd: dir,
        slug: "test-edge-fn-shared-cache",
        compatEpoch: 2,
        compatFlags: ["allow_shared_fetch_cache"],
      });
      expect(cacheOptOutArtifact.runtimeCompat).toEqual({
        compat_epoch: 2,
        compat_flags: ["allow_shared_fetch_cache"],
      });
      expect(cacheOptOutArtifact.resolvedCompatFlags).toEqual({
        strictFetchRedirectError: true,
        strictFetchCacheMode: false,
        strictResponseType: true,
      });

      await expect(
        bundleEdgeFunctionArtifact({
          entrypoint: "index.ts",
          cwd: dir,
          slug: "retired-epoch1-fn",
          compatEpoch: 1,
        }),
      ).rejects.toThrow(/retired epoch floor/);

      await expect(
        bundleEdgeFunctionArtifact({
          entrypoint: "index.ts",
          cwd: dir,
          slug: "conflict-fn",
          compatEpoch: 2,
          compatFlags: ["strict_fetch_cache_mode", "allow_shared_fetch_cache"],
        }),
      ).rejects.toThrow(/mutually exclusive/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("neutralizes inert Bun __require declaration and ignores string-literal import() hints while rejecting active __require calls or dynamic imports", () => {
    const cleaned = sanitizeAndVerifyEdgeBundle(
      [
        "var __require = import.meta.require;",
        'const hint = "set globalThis.File to import(\'node:buffer\').File or createRequire(url)";',
        'export default { fetch: () => new Response(hint) };',
      ].join("\n"),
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

  test("enforces verifyZeroEval by default and stamps explicit legacyEvalOptOut metadata when opted out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "compiler-edge-zero-eval-"));
    try {
      await writeFile(
        join(dir, "clean.ts"),
        'export default { fetch: () => new Response("clean") };\n',
        "utf8",
      );
      const cleanArtifact = await bundleEdgeFunctionArtifact({
        entrypoint: "clean.ts",
        cwd: dir,
        slug: "clean-fn",
      });
      expect(cleanArtifact.zeroEvalVerified).toBe(true);
      expect(cleanArtifact.legacyEvalOptOut).toBeUndefined();

      await writeFile(
        join(dir, "eval-fn.ts"),
        'const compile = new Function("x", "return x * 2");\nexport default { fetch: () => new Response(String(compile(21))) };\n',
        "utf8",
      );
      await expect(
        bundleEdgeFunctionArtifact({
          entrypoint: "eval-fn.ts",
          cwd: dir,
          slug: "eval-fn",
        }),
      ).rejects.toThrow(/new Function/);

      const legacyOptOut = await bundleEdgeFunctionArtifact({
        entrypoint: "eval-fn.ts",
        cwd: dir,
        slug: "eval-fn",
        verifyZeroEval: false,
      });
      expect(legacyOptOut.zeroEvalVerified).toBe(false);
      expect(legacyOptOut.legacyEvalOptOut).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects non-portable libpg-query wasm loaders and build-host node_modules paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "compiler-edge-portable-"));
    try {
      await writeFile(
        join(dir, "wasm-fn.ts"),
        'const asset = "libpg-query/wasm/libpg-query.js";\nexport default { fetch: () => new Response(asset) };\n',
        "utf8",
      );
      await expect(
        bundleEdgeFunctionArtifact({
          entrypoint: "wasm-fn.ts",
          cwd: dir,
          slug: "wasm-fn",
        }),
      ).rejects.toThrow(/non-portable SQL parser asset reference/);

      const modDir = join(dir, "node_modules", "leaky-edge-cjs");
      await Bun.write(
        join(modDir, "package.json"),
        JSON.stringify({ name: "leaky-edge-cjs", version: "1.0.0", main: "index.cjs" }),
      );
      await Bun.write(
        join(modDir, "index.cjs"),
        "module.exports = { dir: __dirname };\n",
      );
      await writeFile(
        join(dir, "leaky-fn.ts"),
        'import leaky from "leaky-edge-cjs";\nexport default { fetch: () => new Response(leaky.dir) };\n',
        "utf8",
      );
      await expect(
        bundleEdgeFunctionArtifact({
          entrypoint: "leaky-fn.ts",
          cwd: dir,
          slug: "leaky-fn",
          verifyZeroEval: false,
        }),
      ).rejects.toThrow(/non-portable build-host node_modules path/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
