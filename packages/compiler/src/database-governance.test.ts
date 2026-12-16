import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseSources } from "@supacloud/db/source-contracts";
import { checkProject, compileProject } from "./compile";
import { compileOptionsFromConfig, defineSupacloudConfig, loadSupacloudConfig } from "./config";
import { createIncrementalCompiler } from "./incremental";
import { watchProject } from "./watch";
import { checkDatabaseGovernance } from "./database-governance";
import { GOOD_PROJECT_FILES } from "./fixtures/good-project";
import { writeFixtureProject } from "./fixtures/helpers";
import type { CompileOptions, WatchHandle } from "./types";

const roots: string[] = [];
const compilers: ReturnType<typeof createIncrementalCompiler>[] = [];
let handle: WatchHandle | undefined;
afterEach(async () => {
  await handle?.close();
  handle = undefined;
  for (const compiler of compilers.splice(0)) await compiler.reset();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const module = {
  name: "items", tables: ["public.items"], policies: [], functions: [], triggers: [], grants: [],
};

// Only the test fixture replaces transport. The worker still runs real source, lint and reconciliation code.
const fakeTransport = `
import { readFileSync } from "node:fs";
Reflect.set(Bun, "SQL", class {
  async unsafe(sql) {
    const state = JSON.parse(readFileSync(new URL("./state.json", import.meta.url), "utf8"));
    if (state.error) throw new Error("postgres://private-secret@example.invalid/private");
    if (sql.includes("FROM pg_trigger")) return state.triggers ?? [];
    return sql.includes("FROM pg_class")
      ? [{ schema: "public", name: "items", rls_enabled: state.rls, rls_forced: false }] : [];
  }
  async close() {}
});
`;
async function fixture(): Promise<{ root: string; options: CompileOptions }> {
  const root = await mkdtemp(join(tmpdir(), "compiler-database-mode-"));
  roots.push(root);
  await writeFixtureProject(root, {
    ...GOOD_PROJECT_FILES,
    "database.sources.json": JSON.stringify({
      version: 1, schema: ["db/schema.ts"], functions: "db/functions", migrations: "migrations",
      contracts: "db/contracts", audit: "output/database-audit", consumers: ["src"],
      auditConsumers: [], role: "authenticated",
    }),
    "db/schema.ts": "export const items = 'fixture structure';",
    "db/modules.mjs": fakeTransport + `export default ${JSON.stringify(module)};`,
    "db/state.json": JSON.stringify({ rls: true }),
    "migrations/001.sql": "SELECT 1;",
  });
  await mkdir(join(root, "db/functions"));
  expect((await databaseSources(root, "generate")).ok).toBe(true);
  return { root, options: {
    rootDir: root, outDir: join(root, "generated"), strict: false,
    databaseGovernance: {
      mode: "enforce", projectRoot: root, moduleFile: "db/modules.mjs",
      databaseUrl: "postgres://fixture:fixture@localhost/fixture",
    },
  } };
}

test("configuration defaults off, resolves project root and rejects malformed modes", () => {
  expect(defineSupacloudConfig().databaseGovernance?.mode).toBe("off");
  expect(defineSupacloudConfig().databaseGovernance?.ownership).toBeUndefined();
  expect(compileOptionsFromConfig({ databaseGovernance: { mode: "enforce", ownership: "assist" } }, "/project"))
    .toMatchObject({ databaseGovernance: { mode: "enforce", ownership: "assist" } });
  expect(compileOptionsFromConfig({ databaseGovernance: { mode: "check" } }, "/project"))
    .toMatchObject({ databaseGovernance: { mode: "check", projectRoot: "/project" } });
  expect(compileOptionsFromConfig({ root: "src", databaseGovernance: { mode: "enforce" } }, "/project"))
    .toMatchObject({ rootDir: "/project/src", databaseGovernance: { projectRoot: "/project" } });
  for (const value of [false, null, {}, { mode: "warn" }, { mode: "enforce", schemas: [] },
    { mode: "enforce", databaseUrlEnv: "bad-name" }, { mode: "enforce", optional: true },
    { mode: "enforce", ownership: "warn" }]) {
    expect(() => Reflect.apply(defineSupacloudConfig, undefined, [{ databaseGovernance: value }])).toThrow();
  }
});

test("offline checks run module and lint contracts without database credentials", async () => {
  const { root, options } = await fixture();
  const validModule = await readFile(join(root, "db/modules.mjs"), "utf8");
  const offline = {
    ...options.databaseGovernance!, mode: "check" as const,
    databaseUrl: "not-a-database-url",
  };
  expect(await checkDatabaseGovernance(root, offline)).toEqual([]);
  await writeFile(join(root, "db/modules.mjs"), "throw new Error('module import failed');");
  expect(await checkDatabaseGovernance(root, offline)).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: "database-governance", severity: "error" })]),
  );
  await writeFile(join(root, "db/modules.mjs"), validModule);
  await writeFile(join(root, "supacloud.config.mjs"), `export default ${JSON.stringify({
    root: ".", outDir: "generated", include: ["src/**/*.ts"], strict: false, requireRouteContracts: false,
    databaseGovernance: {
      mode: "enforce", projectRoot: ".", moduleFile: "db/modules.mjs", schemas: ["public"],
    },
  })};`);
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "db/policies.sql"), "create policy items_read on public.items;");
  await writeFile(join(root, "tests/items-policy.sql"), "select 1;");
  const policyModule = {
    ...module,
    policies: [{
      name: "items_read", table: "public.items", operation: "select", roles: ["authenticated"],
      source: "db/policies.sql", tests: ["tests/items-policy.sql"],
    }],
  };
  await writeFile(join(root, "db/modules.mjs"), fakeTransport + `export default ${JSON.stringify(policyModule)};`);
  expect((await checkDatabaseGovernance(root, offline)).some(item => item.code === "database-sql-contract")).toBe(true);
  const child = Bun.spawn([
    Bun.which("bun") ?? "bun", "--no-env-file", join(import.meta.dir, "cli.ts"), "check", "--offline", "--json",
  ], {
    cwd: root, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, SUPACLOUD_API_URL: "", SUPACLOUD_API_TOKEN: "", SUPACLOUD_PROJECT_REF: "" },
  });
  const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  const report = JSON.parse(stdout) as { diagnostics?: Array<{ code: string }> };
  expect(report.diagnostics?.some(item => item.code === "database-catalog-unavailable")).toBe(false);
  expect(report.diagnostics?.some(item => item.code === "database-sql-contract")).toBe(true);
  expect(status).toBe(1);
  await writeFile(join(root, "db/modules.mjs"), validModule);
  await rm(join(root, "database.sources.json"));
  expect(await checkDatabaseGovernance(root, offline)).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: "database-source-contract", severity: "error" })]),
  );
  expect(await checkDatabaseGovernance(root, { mode: "off" })).toEqual([]);
});

test("offline governance binds Command RPC capabilities to registry or catalog artifacts", async () => {
  const { root, options } = await fixture();
  await writeFile(join(root, "rpc-registry.json"), JSON.stringify([{ name: "approveCase" }]));
  const governance = {
    ...options.databaseGovernance!, mode: "check" as const,
    rpcBoundary: { registry: "rpc-registry.json" },
  };
  expect(await checkDatabaseGovernance(root, governance, ["approveCase"])).toEqual([]);
  const missing = await checkDatabaseGovernance(root, governance, ["unownedCase"]);
  expect(missing).toEqual([expect.objectContaining({ code: "database-rpc-boundary", severity: "error" })]);
});

test("ownership assistance reports warnings and preserves structured evidence", async () => {
  const { root } = await fixture();
  const declared = (name: string, ownership: unknown[], grants: unknown[]) => ({
    name, tables: ["public.items"], policies: [], functions: [], triggers: [], grants, operationOwnership: ownership,
  });
  const writeModules = async (values: unknown[]) => {
    await writeFile(join(root, "db/modules.mjs"), fakeTransport + `export default ${JSON.stringify(values)};`);
  };
  const assist = { mode: "check" as const, ownership: "assist" as const, projectRoot: root, moduleFile: "db/modules.mjs" };
  await mkdir(join(root, "db/grants"), { recursive: true });
  await writeFile(join(root, "db/grants/items_select.sql"), "grant select on public.items to authenticated;");
  await writeFile(join(root, "db/grants/items_write.sql"), "grant all on public.items to authenticated;");

  await writeModules([declared("items", [], [
    { object: "public.items", privilege: "SELECT", role: "authenticated", source: "db/grants/items_select.sql" },
    { object: "public.items", privilege: "ALL", role: "authenticated", source: "db/grants/items_write.sql" },
  ])]);
  const warnings = await checkDatabaseGovernance(root, assist);
  expect(warnings).toHaveLength(4);
  expect(warnings.every(item => item.code === "database-operation-ownership" && item.severity === "warn")).toBe(true);
  const selectWarning = warnings.find(item => item.message.includes("public.items.select"));
  const insertWarning = warnings.find(item => item.message.includes("public.items.insert"));
  expect(selectWarning).toMatchObject({
    message: expect.stringContaining("suggested owner postrust-data-api"),
    evidence: expect.arrayContaining([
      expect.objectContaining({ kind: "grant", role: "authenticated", privilege: "SELECT" }),
      expect.objectContaining({ kind: "suggestion", owner: "postrust-data-api" }),
    ]),
  });
  expect(insertWarning).toMatchObject({
    message: expect.stringContaining("ambiguous"),
    suggestion: expect.stringContaining("supacloud db operation-ownership suggest"),
    evidence: expect.arrayContaining([expect.objectContaining({
      kind: "suggestion", candidates: ["durable-command", "postrust-data-api"],
    })]),
  });

  const ownership = ["select", "insert", "update", "delete"].map(operation => ({
    table: "public.items", operation,
    owner: operation === "select" ? "postrust-data-api" : "durable-command",
  }));
  await writeModules([declared("items", ownership, [])]);
  expect((await checkDatabaseGovernance(root, assist))
    .filter(item => item.code === "database-operation-ownership")).toEqual([]);

  const enforce = { ...assist, ownership: "enforce" as const };
  expect((await checkDatabaseGovernance(root, enforce))
    .filter(item => item.code === "database-operation-ownership")).toEqual([]);

  await writeModules([declared("items", [], [])]);
  const errors = (await checkDatabaseGovernance(root, enforce))
    .filter(item => item.code === "database-operation-ownership");
  expect(errors).toHaveLength(4);
  expect(errors.every(item => item.severity === "error" && item.message.includes("unknown"))).toBe(true);
  expect(errors.every(item => item.suggestion?.includes("ownership to \"enforce\""))).toBe(true);
});

test("strict compilation keeps ownership assistance warnings non-blocking", async () => {
  const { root, options } = await fixture();
  const assist = {
    mode: "check" as const,
    ownership: "assist" as const,
    projectRoot: root,
    moduleFile: "db/modules.mjs",
  };
  const compiled = await compileProject({
    ...options,
    strict: true,
    databaseGovernance: assist,
  });
  expect(compiled.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "database-operation-ownership", severity: "warn" }),
  ]));
  expect(compiled.diagnostics.filter(item => item.severity === "error")).toEqual([]);
  expect(compiled.written.length).toBeGreaterThan(0);
});

test("compiler rejects conflicting table operation ownership before catalog reconciliation", async () => {
  const { root, options } = await fixture();
  const owned = (name: string, owner: string) => ({
    name, tables: ["public.items"], policies: [], functions: [], triggers: [], grants: [],
    operationOwnership: [{ table: "public.items", operation: "select", owner }],
  });
  const writeModules = async (values: unknown[]) => {
    await writeFile(join(root, "db/modules.mjs"), fakeTransport + `export default ${JSON.stringify(values)};`);
  };
  await writeModules([owned("reader", "postrust-data-api"), owned("writer", "durable-command")]);
  expect(await checkDatabaseGovernance(root, options.databaseGovernance)).toEqual([
    expect.objectContaining({
      severity: "error",
      code: "database-operation-ownership",
      message: expect.stringContaining("public.items.select"),
    }),
  ]);
  await writeModules([owned("reader", "postrust-data-api"), owned("reader-two", "postrust-data-api")]);
  expect(await checkDatabaseGovernance(root, options.databaseGovernance)).toEqual([]);
});

test("offline compile and incremental checks fail closed on stale contracts without repairing artifacts", async () => {
  const { root, options } = await fixture();
  const offline: CompileOptions = {
    ...options, databaseGovernance: { mode: "check", projectRoot: root, moduleFile: "db/modules.mjs" },
  };
  const compiler = createIncrementalCompiler();
  compilers.push(compiler);
  expect((await compiler.compile(offline)).diagnostics.filter(item => item.severity === "error")).toEqual([]);
  expect((await compiler.compile(offline, [])).stats.cacheHit).toBe(true);
  const before = await readFile(join(options.outDir, "app.manifest.json"), "utf8");
  await writeFile(join(root, "db/schema.ts"), "export const changed = true;");
  const failed = await compiler.compile({ ...offline, writeOnError: true }, []);
  expect(failed.written).toEqual([]);
  expect(failed.stats.cacheHit).toBe(false);
  expect(failed.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "database-source-contract", severity: "error" }),
  ]));
  expect((await checkProject(offline)).upToDate).toBe(false);
  expect(await readFile(join(options.outDir, "app.manifest.json"), "utf8")).toBe(before);
  expect((await databaseSources(root, "check")).ok).toBe(false);
}, 30_000);

test("off does not require database adoption; enforce blocks without source contracts even with writeOnError", async () => {
  const { root, options } = await fixture();
  await rm(join(root, "database.sources.json"));
  const off = await compileProject({ ...options, databaseGovernance: { mode: "off" } });
  expect(off.diagnostics.filter(item => item.severity === "error")).toEqual([]);
  const before = await readFile(join(options.outDir, "application.ts"), "utf8");
  const failed = await compileProject({ ...options, writeOnError: true });
  expect(failed.written).toEqual([]);
  expect(failed.diagnostics.some(item => item.code === "database-source-contract")).toBe(true);
  expect(await readFile(join(options.outDir, "application.ts"), "utf8")).toBe(before);
  expect((await checkProject(options)).upToDate).toBe(false);
}, 30_000);

test("successful compilation checks live drift again on incremental cache hits and preserves artifacts", async () => {
  const { root, options } = await fixture();
  const compiler = createIncrementalCompiler();
  compilers.push(compiler);
  expect((await compiler.compile(options)).diagnostics.filter(item => item.severity === "error")).toEqual([]);
  expect((await checkProject(options)).upToDate).toBe(true);
  const before = await readFile(join(options.outDir, "app.manifest.json"), "utf8");
  await writeFile(join(root, "db/state.json"), JSON.stringify({ rls: false }));
  const failed = await compiler.compile({ ...options, writeOnError: true }, []);
  expect(failed.diagnostics.some(item => item.code === "database-catalog-rls-disabled")).toBe(true);
  expect(failed.written).toEqual([]);
  expect(failed.stats.cacheHit).toBe(false);
  expect(await readFile(join(options.outDir, "app.manifest.json"), "utf8")).toBe(before);
  await writeFile(join(root, "db/state.json"), JSON.stringify({ rls: true }));
  expect((await compiler.compile(options, [])).diagnostics.filter(item => item.severity === "error")).toEqual([]);
}, 30_000);

test("catalog drift warnings stay warnings instead of blocking compilation", async () => {
  const { root, options } = await fixture();
  // Platform bootstrap creates realtime triggers outside the app module manifest.
  // That drift must surface as a warning instead of failing the whole compilation.
  await writeFile(join(root, "db/state.json"), JSON.stringify({
    rls: true,
    triggers: [{ schema: "public", table: "items", name: "realtime_notify_trigger", enabled: true }],
  }));
  expect(await checkDatabaseGovernance(root, options.databaseGovernance)).toEqual([
    expect.objectContaining({
      severity: "warn",
      code: "database-catalog-undeclared-trigger",
    }),
  ]);
  const compiled = await compileProject(options);
  expect(compiled.diagnostics.filter(item => item.severity === "error")).toEqual([]);
  expect(compiled.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ severity: "warn", code: "database-catalog-undeclared-trigger" }),
  ]));
  // Drift warnings must not stop artifact generation either.
  expect(compiled.written.length).toBeGreaterThan(0);
  const checked = await checkProject(options);
  expect(checked.upToDate).toBe(true);
  expect(checked.mismatches).toEqual([]);
  // Strict mode still escalates warnings to errors, so the same catalog blocks.
  const strict = await compileProject({ ...options, strict: true });
  expect(strict.written).toEqual([]);
  expect(strict.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ severity: "error", code: "database-catalog-undeclared-trigger" }),
  ]));
  // Opting into catalogWarnings: "warn" keeps catalog drift warnings non-blocking even in strict mode.
  const strictWarnOnly = await compileProject({
    ...options,
    strict: true,
    databaseGovernance: { ...options.databaseGovernance!, catalogWarnings: "warn" },
  });
  expect(strictWarnOnly.written.length).toBeGreaterThan(0);
  expect(strictWarnOnly.diagnostics.filter(item => item.severity === "error")).toEqual([]);
  expect(strictWarnOnly.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ severity: "warn", code: "database-catalog-undeclared-trigger" }),
  ]));
}, 30_000);

test("missing connection, stale sources and cached module declarations cannot silently pass", async () => {
  const { root, options } = await fixture();
  const missing = await checkDatabaseGovernance(root, {
    ...options.databaseGovernance!, databaseUrl: undefined, databaseUrlEnv: "SUPACLOUD_TEST_ABSENT_DATABASE_URL",
  });
  expect(missing.some(item => item.code === "database-catalog-unavailable")).toBe(true);
  expect(await checkDatabaseGovernance(root, options.databaseGovernance)).toEqual([]);
  await writeFile(join(root, "db/modules.mjs"), fakeTransport + "export default [];");
  expect((await checkDatabaseGovernance(root, options.databaseGovernance)).length).toBeGreaterThan(0);
  await writeFile(join(root, "db/modules.mjs"), fakeTransport + `export default ${JSON.stringify(module)};`);
  expect(await checkDatabaseGovernance(root, options.databaseGovernance)).toEqual([]);
  await writeFile(join(root, "db/schema.ts"), "export const changed = true;");
  expect((await checkDatabaseGovernance(root, options.databaseGovernance))[0]?.code).toBe("database-source-contract");
});

test("enforce reconciles through the platform Management API when no database URL is configured", async () => {
  const { root, options } = await fixture();
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe("/v1/projects/project-ref/database/module-check");
      expect(request.headers.get("authorization")).toBe("Bearer platform-token");
      const body = await request.json() as { modules?: unknown; schemas?: unknown };
      expect(Array.isArray(body.modules)).toBe(true);
      expect(body.schemas).toEqual(["public"]);
      return Response.json({
        ok: true,
        schemas: ["public"],
        total_modules: 1,
        reports: [{ module: "items", ok: true, issues: [] }],
      });
    },
  });
  try {
    const databaseGovernance = {
      ...options.databaseGovernance!,
      databaseUrl: undefined,
      databaseUrlEnv: "SUPACLOUD_TEST_ABSENT_DATABASE_URL",
    };
    const original = {
      apiUrl: process.env.SUPACLOUD_API_URL,
      apiToken: process.env.SUPACLOUD_API_TOKEN,
      projectRef: process.env.SUPACLOUD_PROJECT_REF,
    };
    process.env.SUPACLOUD_API_URL = `http://127.0.0.1:${server.port}`;
    process.env.SUPACLOUD_API_TOKEN = "platform-token";
    process.env.SUPACLOUD_PROJECT_REF = "project-ref";
    try {
      expect(await checkDatabaseGovernance(root, databaseGovernance)).toEqual([]);
    } finally {
      for (const [key, value] of Object.entries({
        SUPACLOUD_API_URL: original.apiUrl,
        SUPACLOUD_API_TOKEN: original.apiToken,
        SUPACLOUD_PROJECT_REF: original.projectRef,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    server.stop(true);
  }
});

test("malformed manifests, unreadable SQL and module/connection exceptions fail without secrets", async () => {
  const { root, options } = await fixture();
  for (const body of [
    "throw new Error('postgres://private-secret@example.invalid/private');",
    `export default ${JSON.stringify({ ...module, tables: [1] })};`,
    `export default ${JSON.stringify({ ...module, functions: [{ name: "public.lookup", security: "invoker", source: "missing.sql" }] })};`,
  ]) {
    await writeFile(join(root, "db/modules.mjs"), body);
    const result = await checkDatabaseGovernance(root, options.databaseGovernance);
    expect(result.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain("private-secret");
  }
  await writeFile(join(root, "db/modules.mjs"), fakeTransport + `export default ${JSON.stringify(module)};`);
  await writeFile(join(root, "db/state.json"), JSON.stringify({ error: true }));
  const result = await checkDatabaseGovernance(root, options.databaseGovernance);
  expect(result[0]?.code).toBe("database-catalog-unavailable");
  expect(JSON.stringify(result)).not.toContain("private-secret");
});

test("SQL lint warnings are enforced as compiler errors", async () => {
  const { root, options } = await fixture();
  const policyModule = {
    ...module,
    policies: [{
      name: "items_read",
      table: "public.items",
      operation: "select",
      roles: ["authenticated"],
      source: "db/policies.sql",
      tests: ["tests/items-policy.sql"],
    }],
  };
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "db/policies.sql"), "create policy items_read on public.items;");
  await writeFile(join(root, "tests/items-policy.sql"), "select 1;");
  await writeFile(join(root, "db/modules.mjs"), fakeTransport + `export default ${JSON.stringify(policyModule)};`);

  const result = await compileProject({ ...options, writeOnError: true });
  expect(result.written).toEqual([]);
  expect(result.diagnostics.filter(item => item.code === "database-sql-contract")).toEqual([
    expect.objectContaining({ severity: "error", message: expect.stringContaining("db/policies.sql:1:") }),
    expect.objectContaining({ severity: "error", message: expect.stringContaining("db/policies.sql:") }),
  ]);
});

test("bundled Node entry resolves the Bun worker and checks catalog drift", async () => {
  const { root, options } = await fixture();
  const outdir = await mkdtemp(join(import.meta.dir, "../.database-governance-build-"));
  roots.push(outdir);
  const build = await Bun.build({
    entrypoints: [
      join(import.meta.dir, "database-governance.ts"),
      join(import.meta.dir, "database-governance-worker.ts"),
    ],
    outdir,
    target: "node",
    external: ["@supacloud/db", "@supacloud/db/source-contracts"],
  });
  expect(build.success).toBe(true);
  for (const rls of [true, false]) {
    await writeFile(join(root, "db/state.json"), JSON.stringify({ rls }));
    const child = Bun.spawn(["node", "--input-type=module", "-e", `
      import { checkDatabaseGovernance } from "./database-governance.js";
      console.log(JSON.stringify(await checkDatabaseGovernance(
        ${JSON.stringify(root)}, ${JSON.stringify(options.databaseGovernance)}
      )));
    `], { cwd: outdir, stdout: "pipe", stderr: "pipe" });
    const [status, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual(rls ? [] : [
      expect.objectContaining({ severity: "error", code: "database-catalog-rls-disabled" }),
    ]);
  }
});

test("CLI loads the same mode and returns failure without generating artifacts", async () => {
  const { root } = await fixture();
  await writeFile(join(root, "supacloud.config.mjs"), `export default {
    root: "src", strict: false, databaseGovernance: { mode: "enforce" }
  };`);
  const config = await loadSupacloudConfig(root);
  expect(config.databaseGovernance?.mode).toBe("enforce");
  await rm(join(root, "database.sources.json"));
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "cli.ts"), "compile", "--json"], {
    cwd: root, stdout: "pipe", stderr: "pipe",
  });
  const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(status).toBe(1);
  expect(JSON.parse(stdout)).toMatchObject({ ok: false, written: [],
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: "database-source-contract" })]) });
});

test.each(["check", "enforce"] as const)("watch in %s mode checks SQL changes outside the compiler source root", async (mode) => {
  const { root, options } = await fixture();
  const events: string[] = [];
  handle = watchProject({
    ...options, rootDir: join(root, "src"), debounceMs: 10,
    databaseGovernance: { ...options.databaseGovernance!, mode },
    onEvent: event => events.push(`${event.type}:${event.initial}`),
  });
  expect((await handle.ready).type).toBe("compiled");
  await writeFile(join(root, "migrations/002.sql"), "SELECT 2;");
  const deadline = Date.now() + 10_000;
  while (!events.includes("compile-error:false") && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  expect(events).toContain("compile-error:false");
}, 20_000);
