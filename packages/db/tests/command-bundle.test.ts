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
