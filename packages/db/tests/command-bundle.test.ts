import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("detached command bundle does not initialize the optional SQL parser", async () => {
  const directory = await mkdtemp(join(tmpdir(), "supacloud-command-bundle-"));
  try {
    const first = await Bun.build({
      entrypoints: [join(import.meta.dir, "../src/command-bun.ts")],
      outdir: join(directory, "package"),
      target: "bun",
      external: ["libpg-query"],
    });
    expect(first.success).toBe(true);
    const entry = join(directory, "entry.ts");
    await Bun.write(entry, `
      import { createBunCommandDatabase } from "./package/command-bun.js";
      const database = createBunCommandDatabase({
        begin: async (run) => run({ unsafe: async () => [{ value: 42 }] }),
      });
      const rows = await database.transaction(tx => tx.query("SELECT 42"));
      if (rows[0].value !== 42) throw new Error("Command transaction failed");
    `);
    const bundled = await Bun.build({
      entrypoints: [entry],
      outdir: join(directory, "detached"),
      target: "bun",
      plugins: [{
        name: "unavailable-parser",
        setup(build) {
          build.onResolve({ filter: /^libpg-query$/ }, () => ({
            path: "parser", namespace: "unavailable-parser",
          }));
          build.onLoad({ filter: /.*/, namespace: "unavailable-parser" }, () => ({
            contents: `throw new Error("Parser must not initialize for command-only runtime");
              export const parse = () => {}; export const fingerprint = () => {};`,
            loader: "js",
          }));
        },
      }],
    });
    expect(bundled.success).toBe(true);
    const child = Bun.spawn([process.execPath, join(directory, "detached/entry.js")], {
      cwd: directory, stdout: "pipe", stderr: "pipe",
    });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(0);
    expect(stderr).toBe("");

    // Verify bundled command-bun.ts contains zero eval, zero new Function, and zero dynamic import()
    const rawBundleText = await first.outputs[0]!.text();
    expect(/\bnew\s+Function\s*\(/u.test(rawBundleText)).toBe(false);
    expect(/(?<![.$\w])eval\s*\(/u.test(rawBundleText)).toBe(false);
    expect(/(?<![.$\w])import\s*\(/u.test(rawBundleText)).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("detached @supacloud/db root and runtime bundles omit libpg-query and stay portable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "supacloud-db-root-bundle-"));
  try {
    const first = await Bun.build({
      entrypoints: [
        join(import.meta.dir, "../src/index.ts"),
        join(import.meta.dir, "../src/runtime.ts"),
      ],
      root: join(import.meta.dir, "../src"),
      outdir: join(directory, "package"),
      target: "node",
      external: [
        "bun",
        "@supacloud/db-zenstack",
        "@supacloud/db-zenstack/model",
        "@supacloud/db-zenstack/cli",
        "libpg-query",
        "typescript",
        "typescript/*",
      ],
    });
    expect(first.success).toBe(true);

    for (const [label, targetFile] of [
      ["root", "./package/index.js"],
      ["runtime", "./package/runtime.js"],
    ] as const) {
      const entry = join(directory, `entry-${label}.ts`);
      await Bun.write(entry, `
        import { createPostgresCommandStore, isSafeDefinerSearchPath } from ${JSON.stringify(targetFile)};
        if (!isSafeDefinerSearchPath(["search_path=public"])) {
          throw new Error("Unexpected search_path check failure");
        }
        const store = createPostgresCommandStore({
          transaction: async (run) => run({ query: async () => [] }),
        });
        const value = await store.transaction(async () => 42);
        if (value !== 42) throw new Error("Command store transaction failed");
      `);

      let parserResolved = false;
      const bundled = await Bun.build({
        entrypoints: [entry],
        outdir: join(directory, `detached-${label}`),
        target: "bun",
        format: "esm",
        packages: "bundle",
        splitting: false,
        minify: true,
        plugins: [{
          name: "unavailable-parser",
          setup(build) {
            build.onResolve({ filter: /^libpg-query(?:\/.*)?$/ }, () => {
              parserResolved = true;
              return { path: "parser", namespace: "unavailable-parser" };
            });
            build.onLoad({ filter: /.*/, namespace: "unavailable-parser" }, () => ({
              contents: `throw new Error("libpg-query must never be bundled or loaded for runtime command apps");
                export const loadModule = async () => {}; export const parse = async () => ({});`,
              loader: "js",
            }));
          },
        }],
      });
      expect(bundled.success).toBe(true);
      if (label === "runtime") {
        expect(parserResolved).toBe(false);
      }

      const bundledText = await bundled.outputs[0]!.text();
      expect(bundledText).not.toContain("libpg-query");
      expect(bundledText).not.toContain("libpg-query.wasm");
      expect(bundledText).not.toContain("must never be bundled");
      expect(/\bnew\s+Function\s*\(/u.test(bundledText)).toBe(false);
      expect(/(?<![.$\w])eval\s*\(/u.test(bundledText)).toBe(false);
      expect(/(?<![.$\w])import\s*\(/u.test(bundledText)).toBe(false);

      const child = Bun.spawn([process.execPath, join(directory, `detached-${label}/entry-${label}.js`)], {
        cwd: directory,
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = await new Response(child.stderr).text();
      expect(await child.exited).toBe(0);
      expect(stderr).toBe("");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("static zero-eval read SQL admission accepts read CTEs and rejects multi-statement, write CTEs, INTO, and FOR UPDATE/SHARE", async () => {
  const { assertStaticReadOnlySql, createBunReadDatabase, createCompiledReadQuery } = await import("../src/command-bun");
  const fp1 = assertStaticReadOnlySql("SELECT id, title FROM public.orders WHERE tenant_id = 'secret-a'");
  const fp2 = assertStaticReadOnlySql("SELECT id, title FROM public.orders WHERE tenant_id = 'secret-b';");
  expect(fp1).toHaveLength(16);
  expect(fp1).toBe(fp2);
  expect(assertStaticReadOnlySql("WITH cte AS (SELECT 1 AS x) SELECT x FROM cte")).toHaveLength(16);
  expect(assertStaticReadOnlySql("SELECT SUBSTRING('abcdef' FROM 1 FOR 3)")).toHaveLength(16);

  expect(() => assertStaticReadOnlySql("   ")).toThrow("Expected one read statement");
  expect(() => assertStaticReadOnlySql("SELECT 1; DELETE FROM public.orders")).toThrow("Expected one read statement");
  expect(() => assertStaticReadOnlySql("DELETE FROM public.orders")).toThrow("Expected SELECT");
  expect(() => assertStaticReadOnlySql("WITH d AS (SELECT 1) DELETE FROM public.orders")).toThrow("Expected SELECT");
  expect(() => assertStaticReadOnlySql("WITH d AS (DELETE FROM public.orders RETURNING *) SELECT * FROM d")).toThrow(
    "Mutating or locking SQL is not a read query",
  );
  expect(() => assertStaticReadOnlySql("SELECT * INTO public.copy FROM public.orders")).toThrow(
    "Mutating or locking SQL is not a read query",
  );
  expect(() => assertStaticReadOnlySql("SELECT * FROM public.orders FOR UPDATE")).toThrow(
    "Mutating or locking SQL is not a read query",
  );
  expect(() => assertStaticReadOnlySql("SELECT * FROM public.orders FOR NO KEY UPDATE")).toThrow(
    "Mutating or locking SQL is not a read query",
  );
  expect(() => assertStaticReadOnlySql("SELECT * FROM public.orders FOR KEY SHARE")).toThrow(
    "Mutating or locking SQL is not a read query",
  );

  const fakePool = {
    begin: async <T>(fn: (conn: { unsafe: (q: string) => Promise<unknown> }) => Promise<T>) =>
      fn({ unsafe: async () => [{ id: "1" }] }),
  } as unknown as import("bun").SQL;
  const readDb = createBunReadDatabase(fakePool, 3_000);
  expect(await readDb.query("SELECT id FROM public.orders")).toEqual([{ id: "1" }]);
  await expect(readDb.query("SELECT * FROM public.orders FOR SHARE")).rejects.toThrow(
    "Mutating or locking SQL is not a read query",
  );

  const badCompiled = createCompiledReadQuery(readDb, {
    sql: "WITH m AS (UPDATE public.orders SET title = 'x' RETURNING id) SELECT * FROM m",
  });
  await expect(badCompiled.warmup()).rejects.toThrow("Mutating or locking SQL is not a read query");
});
