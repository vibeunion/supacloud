import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("@supacloud/db-zenstack runtime entrypoints import @supacloud/db/runtime instead of the mixed @supacloud/db root barrel", async () => {
  const srcDir = join(import.meta.dir);
  const transpiler = new Bun.Transpiler({ loader: "ts" });

  for (const fileName of ["index.ts", "zenstack.ts", "bun-dialect.ts"]) {
    const content = readFileSync(join(srcDir, fileName), "utf8");
    const imports = transpiler.scanImports(content).map((entry) => entry.path);
    expect(imports).not.toContain("@supacloud/db");
    expect(imports).not.toContain("@supacloud/db/governance");
    expect(imports.some((spec) => spec === "libpg-query" || spec.startsWith("libpg-query/"))).toBe(false);
  }

  const outdir = await mkdtemp(join(tmpdir(), "supacloud-db-zenstack-boundary-"));
  try {
    const built = await Bun.build({
      entrypoints: [join(srcDir, "index.ts")],
      root: srcDir,
      outdir,
      target: "node",
      external: [
        "bun",
        "@supacloud/db",
        "@supacloud/db/runtime",
        "@supacloud/db/model-contract",
        "@supacloud/contracts",
        "@zenstackhq/orm",
        "@zenstackhq/schema",
        "@zenstackhq/plugin-policy",
        "kysely",
      ],
    });
    expect(built.success).toBe(true);
    const code = await built.outputs[0]!.text();
    const builtImports = new Bun.Transpiler({ loader: "js" }).scanImports(code).map((entry) => entry.path);
    expect(builtImports).toContain("@supacloud/db/runtime");
    expect(builtImports).not.toContain("@supacloud/db");
    expect(builtImports).not.toContain("@supacloud/db/governance");
    expect(code).not.toContain("libpg-query");
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
});
