import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeProject } from "./analyze";
import {
  createApplicationDevelopmentContext,
  parseApplicationDevelopmentContext,
} from "./application-development";
import {
  materializeProjectAspects,
  renderAspectDiffPreview,
  verifyAspectDivorceEquivalence,
} from "./aspect-diff";
import { compileProject } from "./compile";
import { lowerFabricsConfig } from "./config";
import { matchesAspectPolicy, resolveDefaultAspects } from "./default-aspects";
import { applyDiagnosticFix } from "./fixes";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { inspectApplicationAspects } from "./inspect";
import { SupaCloudLanguageServer } from "./lsp";
import { createDiagnosticRepairPlan } from "./repair-plan";
import { validateGraph } from "./validate";

const RUNTIME_SOURCE = `
export function Module(_options: unknown): ClassDecorator { return () => undefined; }
export function Controller(_pathOrOptions: string | Record<string, unknown>, _options?: unknown): ClassDecorator { return () => undefined; }
export function Command(_options: unknown): ClassDecorator { return () => undefined; }
export function Job(_options: unknown): ClassDecorator { return () => undefined; }
export function Injectable(_options?: unknown): ClassDecorator { return () => undefined; }
export function Get(_path?: string | Record<string, unknown>, _options?: unknown): MethodDecorator { return () => undefined; }
export function Post(_path?: string | Record<string, unknown>, _options?: unknown): MethodDecorator { return () => undefined; }
export function defineModuleFabric<T>(fabric: T): T { return fabric; }
export function defineStaticAspect<T>(meta: unknown, fn: T): T { return fn; }
export function defineStaticAspectFactory<T>(meta: unknown, factory: T): T { return factory; }
`;

test("matchMode='glob' applies wildcards consistently to excludeTags and excludeOperations", () => {
  const globPolicy = {
    id: "p-glob-exclude",
    target: "route" as const,
    aspect: { name: "traceAspect", from: "./aspects" },
    match: {
      matchMode: "glob" as const,
      modules: ["order*"],
      excludeTags: ["internal:*"],
      excludeOperations: ["GET /orders/debug/*"],
    },
  };
  expect(
    matchesAspectPolicy(globPolicy, {
      target: "route",
      moduleName: "orders",
      moduleTags: ["tier:public"],
      operationName: "GET /orders/list",
    }),
  ).toBe(true);
  expect(
    matchesAspectPolicy(globPolicy, {
      target: "route",
      moduleName: "orders",
      moduleTags: ["internal:ops"],
      operationName: "GET /orders/list",
    }),
  ).toBe(false);
  expect(
    matchesAspectPolicy(globPolicy, {
      target: "route",
      moduleName: "orders",
      moduleTags: ["tier:public"],
      operationName: "GET /orders/debug/pprof",
    }),
  ).toBe(false);

  // Default exact mode treats wildcard chars literally
  const exactPolicy = {
    id: "p-exact-exclude",
    target: "route" as const,
    aspect: { name: "traceAspect", from: "./aspects" },
    match: {
      excludeTags: ["internal:*"],
      excludeOperations: ["GET /orders/debug/*"],
    },
  };
  expect(
    matchesAspectPolicy(exactPolicy, {
      target: "route",
      moduleName: "orders",
      moduleTags: ["internal:ops"],
      operationName: "GET /orders/debug/pprof",
    }),
  ).toBe(true);
});

test("diff preview, divorce materialization, and equivalence preserve controller cascade, inherited aspects, and merged hierarchical options", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-metalama-conv-divorce-"));
  try {
    const src = join(dir, "src");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "aspects.ts"),
      `import { defineStaticAspect, defineStaticAspectFactory } from "./runtime";
export const inheritedAuditAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry", inheritable: true },
  async (_ctx: unknown, next: () => Promise<unknown>) => next(),
);
export const ctrlMetricsAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (_ctx: unknown, next: () => Promise<unknown>) => next(),
);
export const retryBudgetAspect = defineStaticAspectFactory(
  { effectKind: "observer", role: "custom", optionsStrategy: "merge" },
  (_cfg: { readonly timeoutMs?: number; readonly retries?: number; readonly label?: string }) =>
    async (_ctx: unknown, next: () => Promise<unknown>) => next(),
);
`,
    );
    await Bun.write(
      join(src, "orders.module.ts"),
      `import { Module, Controller, Get, defineModuleFabric } from "./runtime";
import { inheritedAuditAspect, ctrlMetricsAspect, retryBudgetAspect } from "./aspects";

@Controller({ aspects: [inheritedAuditAspect] })
abstract class BaseOrdersController {}

@Controller({ path: "/orders", aspects: [ctrlMetricsAspect, retryBudgetAspect({ timeoutMs: 2500, label: "ctrl" })] })
export class OrdersController extends BaseOrdersController {
  @Get("/list", { auth: "public", aspects: [retryBudgetAspect({ retries: 2 })] })
  list() { return []; }
}

const ordersFabric = defineModuleFabric({
  weave: [
    {
      id: "orders-retry-default",
      target: "route",
      aspect: { name: "retryBudgetAspect", from: "./src/aspects", args: [{ timeoutMs: 1000, retries: 1, label: "fabric" }] },
    },
  ],
});

@Module({ name: "orders", controllers: [OrdersController], fabric: ordersFabric })
export class OrdersModule {}
`,
    );
    await writeFile(
      join(dir, "supacloud.config.ts"),
      `export default { root: "src", outDir: "generated" };\n`,
      "utf8",
    );

    const rawBefore = await analyzeProject(src);
    const wovenBefore = await resolveDefaultAspects(rawBefore, undefined, src);
    expect(wovenBefore.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);

    // Diff preview recognizes controller cascade & inherited/fabric aspects as woven
    const diff = renderAspectDiffPreview(wovenBefore.graph);
    const listEntry = diff.entries.find((e) => e.operation === "GET /orders/list");
    expect(listEntry).toBeDefined();
    expect(listEntry!.hasWovenAspects).toBe(true);
    expect(listEntry!.after).toContain("ctrlMetricsAspect");
    expect(listEntry!.after).toContain("retryBudgetAspect");

    // Verify merged factoryArgs (fabric < controller < route) are reflected in before graph
    const beforeListArgs = inspectApplicationAspects(wovenBefore.graph)
      .operations.find((op) => op.operation === "GET /orders/list")
      ?.aspectProvenance?.find((p) => p.name === "retryBudgetAspect")?.factoryArgs;
    expect(beforeListArgs).toEqual([{ timeoutMs: 2500, retries: 2, label: "ctrl" }]);

    // Verify inherited aspect is present
    expect(listEntry!.after).toContain("inheritedAuditAspect");

    // Equivalence check detects factoryArgs mismatch
    const mutatedAfter = structuredClone(wovenBefore.graph);
    const targetAsp = mutatedAfter.modules[0]!.controllers[0]!.routes
      .find((r) => r.handler === "list")!.aspects!.find((a) => a.name === "retryBudgetAspect");
    targetAsp!.factoryArgs = [{ timeoutMs: 1000, retries: 1, label: "fabric" }];
    const badEq = verifyAspectDivorceEquivalence(wovenBefore.graph, mutatedAfter);
    expect(badEq.equivalent).toBe(false);
    expect(badEq.mismatches.some((m) => m.includes("args"))).toBe(true);

    // Apply divorce materialization including controller cascade & module fabric weave stripping
    const mat = await materializeProjectAspects({
      rootDir: src,
      projectDir: dir,
      stripConfigPolicies: true,
      dryRun: false,
    });
    expect(mat.operationsMaterialized).toBeGreaterThanOrEqual(1);
    const nextOrdersSrc = await readFile(join(src, "orders.module.ts"), "utf8");
    expect(nextOrdersSrc).not.toContain("weave:");
    expect(nextOrdersSrc).not.toContain("aspects: [ctrlMetricsAspect");
    expect(nextOrdersSrc).toContain('"timeoutMs":2500');
    expect(nextOrdersSrc).toContain('"retries":2');
    expect(nextOrdersSrc).toContain('"label":"ctrl"');

    const rawAfter = await analyzeProject(src);
    const wovenAfter = await resolveDefaultAspects(rawAfter, undefined, src);
    expect(wovenAfter.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    const eq = verifyAspectDivorceEquivalence(wovenBefore.graph, wovenAfter.graph);
    expect(eq).toEqual({ equivalent: true, mismatches: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SC4039 emits allow_experimental_dependency quickfix, projects through delivery wire schema, and fixes cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-metalama-conv-exp-"));
  try {
    const src = join(dir, "src");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "beta.module.ts"),
      `import { Module } from "./runtime";
@Module({ name: "beta", experimental: "Preview billing API" })
export class BetaModule {}
`,
    );
    await Bun.write(
      join(src, "app.module.ts"),
      `import { Module } from "./runtime";
import { BetaModule } from "./beta.module";
@Module({ name: "orders", imports: [BetaModule] })
export class OrdersModule {}
`,
    );

    const graph = await analyzeProject(src);
    const diags = validateGraph(graph);
    const sc4039 = diags.find((d) => d.errorCode === "SC4039");
    expect(sc4039).toBeDefined();
    expect(sc4039!.fix).toEqual({
      type: "allow_experimental_dependency",
      targetFile: "app.module.ts",
      targetModule: "orders",
      dependency: "beta",
    });

    const repairs = createDiagnosticRepairPlan([sc4039!]);
    expect(repairs[0]?.readiness).toBe("preview");

    // Delivery wire contract round-trip
    const devCtx = createApplicationDevelopmentContext({ ...graph, diagnostics: [sc4039!] });
    const parsed = parseApplicationDevelopmentContext(devCtx);
    expect(parsed.diagnostics[0]?.repair).toEqual({
      type: "allow_experimental_dependency",
      readiness: "preview",
    });

    // Apply semantic fix & re-validate
    const applied = await applyDiagnosticFix(sc4039!.fix!, { rootDir: src, dryRun: false });
    expect(applied.changed).toBe(true);
    expect(applied.content).toContain('allowExperimental: ["beta"]');

    const reGraph = await analyzeProject(src);
    expect(validateGraph(reGraph).filter((d) => d.errorCode === "SC4039")).toHaveLength(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LSP hover cards for Job, Controller, and routes plus inspectApplicationAspects fabric parity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-metalama-conv-lsp-"));
  try {
    const src = join(dir, "src");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "aspects.ts"),
      `import { defineStaticAspect } from "./runtime";
export const auditAspect = defineStaticAspect({ effectKind: "observer", role: "telemetry" }, async (_c: unknown, n: () => Promise<unknown>) => n());
`,
    );
    const jobSrc = `import { Job } from "./runtime";
@Job({ name: "orders.sync", mode: "task", idempotency: "required" })
export class OrdersSyncJob {
  async run() { return { ok: true }; }
}
`;
    const modSrc = `import { Module, Controller, Get, defineModuleFabric } from "./runtime";
import { auditAspect } from "./aspects";
import { OrdersSyncJob } from "./orders.job";

@Controller({ path: "/orders", aspects: [auditAspect] })
export class OrdersController {
  @Get("/summary", { auth: "public" })
  summary() { return { total: 1 }; }
}

const ordersFabric = defineModuleFabric({
  weave: [
    { id: "job-audit", target: "job", aspect: { name: "auditAspect", from: "./src/aspects" } },
  ],
});

@Module({ name: "orders", controllers: [OrdersController], jobs: [OrdersSyncJob], fabric: ordersFabric })
export class OrdersModule {}
`;
    await Bun.write(join(src, "orders.job.ts"), jobSrc);
    await Bun.write(join(src, "orders.module.ts"), modSrc);
    await writeFile(
      join(dir, "supacloud.config.ts"),
      `export default {
  root: "src",
  outDir: "generated",
  fabrics: [
    {
      id: "global-obs",
      match: { modules: ["orders"] },
      weave: [{ id: "route-audit", target: "route", aspect: { name: "auditAspect", from: "./src/aspects" } }],
    },
  ],
};
`,
      "utf8",
    );

    // inspectApplicationAspects merges module fabric weave policies
    const raw = await analyzeProject(src);
    const woven = await resolveDefaultAspects(raw, undefined, src, lowerFabricsConfig([
      {
        id: "global-obs",
        match: { modules: ["orders"] },
        weave: [{ id: "route-audit", target: "route", aspect: { name: "auditAspect", from: "./src/aspects" } }],
      },
    ]).aspectPolicies);
    const report = inspectApplicationAspects(woven.graph, {
      aspectPolicies: lowerFabricsConfig([
        {
          id: "global-obs",
          match: { modules: ["orders"] },
          weave: [{ id: "route-audit", target: "route", aspect: { name: "auditAspect", from: "./src/aspects" } }],
        },
      ]).aspectPolicies,
    });
    expect(report.aspectPolicies?.map((p) => p.id).sort()).toEqual(["job-audit", "route-audit"]);

    // CLI aspects --json includes lowered fabrics policy summaries
    const cliProc = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "cli.ts"), "aspects", src, "--json"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect(cliProc.exitCode).toBe(0);
    const cliJson = JSON.parse(new TextDecoder().decode(cliProc.stdout)) as {
      aspectPolicies?: Array<{ id: string }>;
    };
    expect(cliJson.aspectPolicies?.map((p) => p.id).sort()).toEqual(["job-audit", "route-audit"]);

    // LSP hover cards
    const server = new SupaCloudLanguageServer({ rootDir: src });
    const modUri = `file://${join(src, "orders.module.ts")}`;
    const jobUri = `file://${join(src, "orders.job.ts")}`;
    await server.handleMessage({ id: 1, method: "initialize", params: { rootUri: `file://${src}` } });
    await server.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: modUri, languageId: "typescript", version: 1, text: modSrc } },
    });
    await server.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: jobUri, languageId: "typescript", version: 1, text: jobSrc } },
    });

    const jobHover = await server.handleMessage({
      id: 2,
      method: "textDocument/hover",
      params: { textDocument: { uri: jobUri }, position: { line: 2, character: 16 } },
    });
    expect((jobHover?.result as { contents: { value: string } }).contents.value).toContain("Background Job `orders.sync`");

    const ctrlHover = await server.handleMessage({
      id: 3,
      method: "textDocument/hover",
      params: { textDocument: { uri: modUri }, position: { line: 5, character: 16 } },
    });
    const ctrlVal = (ctrlHover?.result as { contents: { value: string } }).contents.value;
    expect(ctrlVal).toContain("Controller `OrdersController`");
    expect(ctrlVal).toContain("auditAspect");

    const routeHover = await server.handleMessage({
      id: 4,
      method: "textDocument/hover",
      params: { textDocument: { uri: modUri }, position: { line: 7, character: 4 } },
    });
    const routeVal = (routeHover?.result as { contents: { value: string } }).contents.value;
    expect(routeVal).toContain("Route `GET /orders/summary`");
    expect(routeVal).toContain("auditAspect");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SC4230 governance ratchet detects per-validator and per-field removals in contracts", () => {
  const baseConfigSource = `export default {
  contracts: [
    {
      name: "createOrder",
      fields: [
        { path: "amount", positive: true },
        { path: "email", email: true },
      ],
    },
    {
      name: "updateOrder",
      fields: [
        { path: "status", notEmpty: true },
      ],
    },
  ],
};
`;
  const currConfigSource = `export default {
  contracts: [
    {
      name: "createOrder",
      fields: [
        { path: "amount", positive: true },
      ],
    },
  ],
};
`;
  const res = checkGovernanceRatchet({ baseConfigSource, currentConfigSource: currConfigSource });
  expect(res.ok).toBe(false);
  expect(res.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("updateOrder"))).toBe(true);
  expect(res.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("email"))).toBe(true);
});
