import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const LIBPG_QUERY_SPECIFIER = (specifier: string): boolean =>
  specifier === "libpg-query" || specifier.startsWith("libpg-query/");

const IMPORT_META_REQUIRE_LIBPG_RE = /\bimport\.meta\.require\s*\(\s*["']libpg-query(?:\/[^"']*)?["']\s*\)/u;

function walkSourceFiles(rootDir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(fullPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function eagerLibpgImports(source: string, loader: "ts" | "js"): string[] {
  const cleaned = source.replace(/^#![^\n]*\r?\n/, "");
  const transpiler = new Bun.Transpiler({ loader });
  const findings: string[] = transpiler
    .scanImports(cleaned)
    .filter((entry) => LIBPG_QUERY_SPECIFIER(entry.path))
    .filter((entry) => entry.kind !== "dynamic-import")
    .map((entry) => entry.kind);

  if (IMPORT_META_REQUIRE_LIBPG_RE.test(cleaned)) {
    findings.push("import-meta-require");
  }
  return findings;
}

const PACKAGE_ENTRYPOINTS = [
  "src/index.ts",
  "src/runtime.ts",
  "src/governance.ts",
  "src/typescript.ts",
  "src/command-bun.ts",
  "src/model.ts",
  "src/model-cli.ts",
  "src/model-contract.ts",
  "src/rpc-boundary.ts",
  "src/zenstack.ts",
  "src/bun-dialect.ts",
  "src/sql-analysis.ts",
  "src/sql-impact-cli.ts",
  "src/source-contracts.ts",
  "src/source-contracts-cli.ts",
] as const;

const PACKAGE_EXTERNALS = [
  "bun",
  "@supacloud/contracts",
  "@supacloud/db-zenstack",
  "@supacloud/db-zenstack/model",
  "@supacloud/db-zenstack/cli",
  "libpg-query",
  "typescript",
  "typescript/*",
];

test("packages/db runtime sources never statically or eagerly require libpg-query", () => {
  const srcDir = join(import.meta.dir);
  const offenders: string[] = [];

  for (const filePath of walkSourceFiles(srcDir)) {
    const content = readFileSync(filePath, "utf8");
    const findings = eagerLibpgImports(content, "ts");
    if (findings.length > 0) {
      offenders.push(`${relative(join(srcDir, ".."), filePath)} (${findings.join(", ")})`);
    }
  }

  expect(offenders).toEqual([]);
});

test("all built packages/db JS entrypoints omit top-level static libpg-query imports and keep runtime entrypoints parser-free", async () => {
  const pkgRoot = join(import.meta.dir, "..");
  const outdir = await mkdtemp(join(tmpdir(), "supacloud-db-lazy-build-"));
  try {
    const built = await Bun.build({
      entrypoints: PACKAGE_ENTRYPOINTS.map((entry) => join(pkgRoot, entry)),
      root: join(pkgRoot, "src"),
      outdir,
      target: "node",
      external: PACKAGE_EXTERNALS,
    });
    expect(built.success).toBe(true);

    const staticOffenders: string[] = [];
    const jsOutputs = built.outputs.filter((output) => output.path.endsWith(".js"));
    expect(jsOutputs.length).toBe(PACKAGE_ENTRYPOINTS.length);

    for (const output of jsOutputs) {
      const code = await output.text();
      const relPath = relative(outdir, output.path);
      const findings = eagerLibpgImports(code, "js");
      if (findings.length > 0) {
        staticOffenders.push(`${relPath} (${findings.join(", ")})`);
      }

      if (relPath === "runtime.js" || relPath === "command-bun.js") {
        const cleaned = code.replace(/^#![^\n]*\r?\n/, "");
        const allImports = new Bun.Transpiler({ loader: "js" }).scanImports(cleaned);
        expect(allImports.some((entry) => LIBPG_QUERY_SPECIFIER(entry.path))).toBe(false);
        expect(allImports.some((entry) => entry.path === "typescript" || entry.path.startsWith("typescript/"))).toBe(false);
        expect(allImports.some((entry) => entry.path === "node:fs" || entry.path === "node:fs/promises" || entry.path === "node:path")).toBe(false);
        expect(code).not.toContain("libpg-query");
      }
    }

    expect(staticOffenders).toEqual([]);
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
});

test("@supacloud/db/runtime and @supacloud/db/governance partition @supacloud/db cleanly without overlap", async () => {
  const [runtimeMod, governanceMod, rootMod] = await Promise.all([
    import("./runtime"),
    import("./governance"),
    import("./index"),
  ]);
  const runtimeKeys = Object.keys(runtimeMod).sort();
  const governanceKeys = Object.keys(governanceMod).sort();
  const rootKeys = Object.keys(rootMod).sort();

  const runtimeSet = new Set(runtimeKeys);
  const overlap = governanceKeys.filter((key) => runtimeSet.has(key));
  expect(overlap).toEqual([]);
  expect([...runtimeKeys, ...governanceKeys].sort()).toEqual(rootKeys);

  // Guard runtime.ts source against importing governance.ts or any build-time governance modules.
  const runtimeSource = readFileSync(join(import.meta.dir, "runtime.ts"), "utf8");
  const runtimeSpecifiers = new Bun.Transpiler({ loader: "ts" })
    .scanImports(runtimeSource)
    .map((entry) => entry.path);
  expect(runtimeSpecifiers.some((spec) => /governance|lint|policy-rls|rpc-source-contracts|sql-to-zmodel|rebac-codegen|data-plane-codegen|module-inference|reconcile|catalog|plan|apply/.test(spec))).toBe(false);
});

test("lintSqlAst fails loudly when libpg-query fails to load while still falling back on SQL syntax errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-lint-loader-"));
  try {
    const lintSrc = join(import.meta.dir, "lint.ts");
    const runWithMock = async (mockContents: string, sql: string): Promise<{ status: number; stdout: string; stderr: string }> => {
      const entry = join(dir, "check.ts");
      await Bun.write(entry, `
        import { lintSqlAst } from ${JSON.stringify(lintSrc)};
        const result = await lintSqlAst(${JSON.stringify(sql)}, "test.sql");
        console.log(JSON.stringify(result));
      `);
      const built = await Bun.build({
        entrypoints: [entry],
        outdir: join(dir, "out"),
        target: "bun",
        plugins: [{
          name: "mock-libpg-query",
          setup(build) {
            build.onResolve({ filter: /^libpg-query$/ }, () => ({
              path: "libpg-query",
              namespace: "mock-libpg-query",
            }));
            build.onLoad({ filter: /.*/, namespace: "mock-libpg-query" }, () => ({
              contents: mockContents,
              loader: "js",
            }));
          },
        }],
      });
      expect(built.success).toBe(true);
      const child = Bun.spawn([process.execPath, join(dir, "out/check.js")], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { status, stdout, stderr };
    };

    const brokenLoader = await runWithMock(
      `export async function loadModule() { throw new Error("ENOENT: missing libpg-query.wasm"); }
       export async function parse() { throw new Error("unreachable"); }`,
      "CREATE FUNCTION public.bad() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;",
    );
    expect(brokenLoader.status).not.toBe(0);
    expect(brokenLoader.stderr).toContain("ENOENT: missing libpg-query.wasm");

    const syntaxError = await runWithMock(
      `export async function loadModule() {}
       export async function parse() { throw new Error("syntax error at or near INVALID"); }`,
      "GRANT SELECT ON TABLE public.items TO PUBLIC; INVALID SQL !!!",
    );
    expect(syntaxError.status).toBe(0);
    const parsed = JSON.parse(syntaxError.stdout) as { issues: Array<{ code: string }> };
    expect(parsed.issues.map((issue) => issue.code)).toContain("grant-to-public");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
