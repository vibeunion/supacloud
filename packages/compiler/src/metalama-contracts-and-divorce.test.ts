import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeProject } from "./analyze";
import {
  formatAspectDiffText,
  materializeProjectAspects,
  renderAspectDiffPreview,
  verifyAspectDivorceEquivalence,
} from "./aspect-diff";
import { lintArchitectureRules } from "./architecture-governance";
import { runAspectTestScenario } from "./aspect-testing";
import { checkProject, compileProject } from "./compile";
import { defineSupacloudConfig, lowerFabricsConfig } from "./config";
import {
  compileContractValidator,
  renderContractsModule,
} from "./contract-codegen";
import {
  matchAspectWildcardPattern,
  matchesAspectPolicy,
  resolveDefaultAspects,
} from "./default-aspects";
import { applyDiagnosticFix } from "./fixes";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { SupaCloudLanguageServer } from "./lsp";
import { createDiagnosticRepairPlan } from "./repair-plan";
import { verifySelfContainedZeroEvalBundle } from "./zero-eval-bundle";

const RUNTIME_SOURCE = `
export function Module(_options: unknown): ClassDecorator { return () => undefined; }
export function Controller(_path: string): ClassDecorator { return () => undefined; }
export function Command(_options: unknown): ClassDecorator { return () => undefined; }
export function Job(_options: unknown): ClassDecorator { return () => undefined; }
export function Get(_path: string, _options?: unknown): MethodDecorator { return () => undefined; }
export function Post(_path: string, _options?: unknown): MethodDecorator { return () => undefined; }
export function defineStaticAspect<T>(_meta: unknown, run: T): T { return run; }
`;

test("recognizes createCacheInvalidationAspect and createContractAspect with SC4035 remove_explicit_aspect quickfix", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-metalama-builtin-"));
  try {
    const src = join(dir, "src");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "orders.module.ts"),
      `import { Module, Controller, Get, Post } from "./runtime";
import { createCacheInvalidationAspect, createContractAspect } from "@supacloud/app/aspects";

const invalidateOrders = createCacheInvalidationAspect({
  store: { get: async () => undefined, set: async () => undefined },
  keys: () => ["orders:list"],
});
const orderContract = createContractAspect({
  requiresFields: [{ path: "amount", rule: { positive: true } }],
});

@Controller("/orders")
export class OrdersController {
  @Get("/", { auth: "public", aspects: [invalidateOrders] })
  list() { return []; }

  @Post("/", { auth: "public", aspects: [invalidateOrders, orderContract] })
  create() { return { ok: true }; }
}

@Module({ name: "orders", controllers: [OrdersController] })
export class OrdersModule {}
`,
    );

    const graph = await analyzeProject(src);
    const woven = await resolveDefaultAspects(graph, undefined, src);
    const ctrl = woven.graph.modules[0]!.controllers[0]!;
    const getRoute = ctrl.routes.find((r) => r.method === "GET")!;
    const postRoute = ctrl.routes.find((r) => r.method === "POST")!;

    expect(getRoute.aspects?.[0]?.effectKind).toBe("observer");
    expect(postRoute.aspects?.[1]?.effectKind).toBe("guard");

    const sc4035 = woven.diagnostics.find((d) => d.errorCode === "SC4035");
    expect(sc4035).toBeDefined();
    expect(sc4035?.fix?.type).toBe("remove_explicit_aspect");

    const plan = createDiagnosticRepairPlan([sc4035!]);
    expect(plan[0]?.readiness).toBe("preview");

    const applied = await applyDiagnosticFix(sc4035!.fix!, { rootDir: src, dryRun: true });
    expect(applied.changed).toBe(true);
    expect(applied.content).not.toContain('aspects: [invalidateOrders]');
    expect(applied.content).toContain('aspects: [invalidateOrders, orderContract]');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compileContractValidator and compileProject emit zero-eval contracts.ts and enforce SC6014/SC6015", async () => {
  const invalidArtifact = compileContractValidator({
    name: "badOrder",
    knownPaths: ["amount", "email"],
    fields: [
      { path: "ghostField", positive: true },
      { path: "invalid..path", min: 10, max: 1 },
    ],
  });
  expect(invalidArtifact.diagnostics.some((d) => d.errorCode === "SC6014")).toBe(true);
  expect(invalidArtifact.diagnostics.some((d) => d.errorCode === "SC6015")).toBe(true);

  const renderedMod = renderContractsModule([
    {
      name: "createOrder",
      knownPaths: ["email", "amount", "items[].qty", "id"],
      fields: [
        { path: "email", required: true, email: true },
        { path: "amount", required: true, positive: true },
        { path: "items[].qty", positive: true },
        { path: "id", phase: "postcondition", required: true, uuid: true },
      ],
    },
  ]);
  expect(renderedMod.diagnostics).toHaveLength(0);

  const jsCode = new Bun.Transpiler({ loader: "ts" }).transformSync(renderedMod.code);
  expect(() =>
    verifySelfContainedZeroEvalBundle(jsCode, { label: "contracts.ts", requireSelfContained: false }),
  ).not.toThrow();

  const tmpModDir = await mkdtemp(join(tmpdir(), "supacloud-contract-run-"));
  try {
    const modPath = join(tmpModDir, "contracts.ts");
    await writeFile(modPath, renderedMod.code, "utf8");
    const mod = await import(pathToFileURL(modPath).href) as {
      createCreateOrderContractAspect: () => (ctx: { input: unknown }, next: () => Promise<unknown>) => Promise<unknown>;
    };
    const aspect = mod.createCreateOrderContractAspect();
    let called = 0;
    await expect(
      aspect({ input: { email: "nope", amount: -1, items: [{ qty: 0 }] } }, async () => {
        called += 1;
        return {};
      }),
    ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });
    expect(called).toBe(0);

    const payload = { id: "550e8400-e29b-41d4-a716-446655440000" };
    const result = await aspect(
      { input: { email: "dev@supacloud.dev", amount: 42, items: [{ qty: 2 }] } },
      async () => {
        called += 1;
        return payload;
      },
    );
    expect(Object.is(result, payload)).toBe(true);
    expect(called).toBe(1);

    await expect(
      aspect(
        { input: { email: "dev@supacloud.dev", amount: 42, items: [{ qty: 2 }] } },
        async () => ({ id: "not-a-uuid" }),
      ),
    ).rejects.toMatchObject({ code: "ASPECT_POSTCONDITION_FAILED" });
  } finally {
    await rm(tmpModDir, { recursive: true, force: true });
  }

  const projDir = await mkdtemp(join(tmpdir(), "supacloud-contract-compile-"));
  try {
    const src = join(projDir, "src");
    const out = join(projDir, "generated");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "orders.module.ts"),
      `import { Module } from "./runtime";
@Module({ name: "orders" })
export class OrdersModule {}
`,
    );
    const compileResult = await compileProject({
      rootDir: src,
      outDir: out,
      strict: false,
      typeSafety: { scanProductionSource: false, noAnyInGenerated: true },
      contracts: [
        {
          name: "createOrder",
          fields: [{ path: "email", required: true, email: true }],
        },
      ],
    });
    expect(compileResult.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    expect(await readFile(join(out, "contracts.ts"), "utf8")).toContain("validateCreateOrderContract");
  } finally {
    await rm(projDir, { recursive: true, force: true });
  }
});

test("enforces SC4240 can-only-be-used-from and SC4241 require-operation-aspects architecture rules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-metalama-arch-"));
  try {
    const src = join(dir, "src");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "vault.module.ts"),
      `import { Module } from "./runtime";
@Module({ name: "vault" })
export class VaultModule {}
`,
    );
    await Bun.write(
      join(src, "marketing.module.ts"),
      `import { Module, Controller, Post } from "./runtime";
import { VaultModule } from "./vault.module";

@Controller("/marketing")
export class MarketingController {
  @Post("/campaign", { auth: "public" })
  create() { return { ok: true }; }
}

@Module({ name: "marketing", imports: [VaultModule], controllers: [MarketingController] })
export class MarketingModule {}
`,
    );
    const graph = await analyzeProject(src);
    const diagnostics = lintArchitectureRules({
      graph,
      rules: [
        {
          id: "vault-restricted",
          kind: "can-only-be-used-from",
          targetModules: ["vault"],
          allowedModules: ["billing"],
        },
        {
          id: "post-telemetry",
          kind: "require-operation-aspects",
          targets: ["route"],
          methods: ["POST"],
          requireRoles: ["telemetry"],
        },
      ],
    });

    const sc4240 = diagnostics.find((d) => d.errorCode === "SC4240");
    const sc4241 = diagnostics.find((d) => d.errorCode === "SC4241");
    expect(sc4240).toBeDefined();
    expect(sc4240?.fix?.type).toBe("remove_module_import");
    expect(sc4241).toBeDefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reorder_explicit_aspects quickfix reorders explicit aspect array cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-metalama-reorder-"));
  try {
    const file = join(dir, "orders.ts");
    await writeFile(
      file,
      `import { Command } from "./runtime";
@Command({ name: "orders.create", permission: "orders:create", transaction: "required", idempotency: "required", aspects: [innerAspect, outerAspect] })
export class CreateOrderCommand {}
`,
      "utf8",
    );
    const res = await applyDiagnosticFix(
      {
        type: "reorder_explicit_aspects",
        targetFile: "orders.ts",
        ownerKind: "command",
        ownerClass: "CreateOrderCommand",
        expectedOrder: ["outerAspect", "innerAspect"],
      },
      { rootDir: dir, dryRun: false },
    );
    expect(res.changed).toBe(true);
    expect(await readFile(file, "utf8")).toContain("aspects: [outerAspect, innerAspect]");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("aspect diff preview, materializeProjectAspects (divorce) round-trip, CLI aspects, and LSP route inlay hints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-metalama-divorce-"));
  try {
    const src = join(dir, "src");
    const out = join(dir, "generated");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "aspects.ts"),
      `import { defineStaticAspect } from "./runtime";
export const auditTraceAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (_ctx: unknown, next: () => Promise<unknown>) => next(),
);
`,
    );
    await Bun.write(
      join(src, "orders.module.ts"),
      `import { Module, Controller, Get } from "./runtime";

@Controller("/orders")
export class OrdersController {
  @Get("/", { auth: "public" })
  list() { return []; }
}

@Module({ name: "orders", controllers: [OrdersController] })
export class OrdersModule {}
`,
    );
    await Bun.write(
      join(dir, "supacloud.config.ts"),
      `export default {
  root: "src",
  outDir: "generated",
  defaultAspects: {
    route: [{ name: "auditTraceAspect", from: "./src/aspects" }],
  },
  fabrics: [
    {
      id: "orders-fabric",
      match: { modules: ["orders"] },
      weave: [],
    },
  ],
};
`,
    );

    const rawGraph = await analyzeProject(src);
    const woven = await resolveDefaultAspects(
      rawGraph,
      { route: [{ name: "auditTraceAspect", from: "./src/aspects" }] },
      src,
    );
    const diffReport = renderAspectDiffPreview(woven.graph, { target: "orders" });
    expect(diffReport.entries).toHaveLength(1);
    expect(diffReport.entries[0]?.hasWovenAspects).toBe(true);
    expect(formatAspectDiffText(diffReport)).toContain("[default/defaultAspects]");

    const server = new SupaCloudLanguageServer({
      rootDir: src,
      analyze: async () => ({ graph: woven.graph, diagnostics: [] }),
    });
    const uri = pathToFileURL(join(src, "orders.module.ts")).toString();
    const text = await readFile(join(src, "orders.module.ts"), "utf8");
    await server.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: "typescript", version: 1, text } },
    });
    const hintsRes = await server.handleMessage({
      id: 1,
      method: "textDocument/inlayHint",
      params: { textDocument: { uri } },
    });
    const hints = hintsRes?.result as Array<{ label: string }>;
    expect(hints.some((h) => h.label.includes("auditTraceAspect"))).toBe(true);

    const lensesRes = await server.handleMessage({
      id: 2,
      method: "textDocument/codeLens",
      params: { textDocument: { uri } },
    });
    const lenses = lensesRes?.result as Array<{ command: { title: string; command: string; arguments: unknown[] } }>;
    const diffLens = lenses.find((l) => l.command.command === "supacloud.previewAspectDiff");
    expect(diffLens).toBeDefined();
    const diffCmdRes = await server.handleMessage({
      id: 3,
      method: "workspace/executeCommand",
      params: diffLens!.command,
    });
    expect((diffCmdRes?.result as { diff: string }).diff).toContain("auditTraceAspect");

    // CLI aspects --diff --json
    const cliProc = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "cli.ts"), "aspects", src, "--diff", "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(cliProc.exitCode).toBe(0);
    const cliJson = JSON.parse(new TextDecoder().decode(cliProc.stdout)) as { entries: unknown[] };
    expect(cliJson.entries.length).toBe(1);

    // Dry-run materialization
    const dryRes = await materializeProjectAspects({
      rootDir: src,
      projectDir: dir,
      defaultAspects: { route: [{ name: "auditTraceAspect", from: "./src/aspects" }] },
      fabrics: [{ id: "orders-fabric", match: { modules: ["orders"] }, weave: [] }],
      stripConfigPolicies: true,
      dryRun: true,
    });
    expect(dryRes.operationsMaterialized).toBe(1);
    expect(await readFile(join(src, "orders.module.ts"), "utf8")).not.toContain("auditTraceAspect");

    // Apply materialization (divorce)
    const appliedRes = await materializeProjectAspects({
      rootDir: src,
      projectDir: dir,
      defaultAspects: { route: [{ name: "auditTraceAspect", from: "./src/aspects" }] },
      fabrics: [{ id: "orders-fabric", match: { modules: ["orders"] }, weave: [] }],
      stripConfigPolicies: true,
      dryRun: false,
    });
    expect(appliedRes.dryRun).toBe(false);
    const nextOrders = await readFile(join(src, "orders.module.ts"), "utf8");
    expect(nextOrders).toContain("auditTraceAspect");
    expect(nextOrders).toContain("aspects: [auditTraceAspect]");
    const nextConfig = await readFile(join(dir, "supacloud.config.ts"), "utf8");
    expect(nextConfig).not.toContain("defaultAspects");
    expect(nextConfig).not.toContain("fabrics");

    // CLI aspects --materialize forwards fabrics weave policies from supacloud.config.ts
    await Bun.write(
      join(src, "orders.module.ts"),
      `import { Module, Controller, Get } from "./runtime";

@Controller("/orders")
export class OrdersController {
  @Get("/", { auth: "public" })
  list() { return []; }
}

@Module({ name: "orders", controllers: [OrdersController] })
export class OrdersModule {}
`,
    );
    await Bun.write(
      join(dir, "supacloud.config.ts"),
      `export default {
  root: "src",
  outDir: "generated",
  fabrics: [
    {
      id: "orders-fabric",
      match: { modules: ["orders"] },
      weave: [{ target: "route", aspect: { name: "auditTraceAspect", from: "./src/aspects" } }],
    },
  ],
};
`,
    );
    const cliMatProc = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "cli.ts"), "aspects", src, "--materialize", "--strip-config", "--write", "--json"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect(cliMatProc.exitCode).toBe(0);
    const cliMatJson = JSON.parse(new TextDecoder().decode(cliMatProc.stdout)) as { operationsMaterialized: number };
    expect(cliMatJson.operationsMaterialized).toBe(1);
    expect(await readFile(join(src, "orders.module.ts"), "utf8")).toContain("aspects: [auditTraceAspect]");
    expect(await readFile(join(dir, "supacloud.config.ts"), "utf8")).not.toContain("fabrics");

    // Re-check project with zero implicit policies
    const compiled = await compileProject({
      rootDir: src,
      outDir: out,
      strict: false,
      requireRouteContracts: false,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    const checked = await checkProject({
      rootDir: src,
      outDir: out,
      strict: false,
      requireRouteContracts: false,
    });
    expect(checked.upToDate).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("enriched contract codegen: hoisted patterns, bounds, formats, uniqueItems, cross-field comparisons, and STATIC_ASPECT_META", async () => {
  const bad = compileContractValidator({
    name: "rangeBad",
    knownPaths: ["minVal", "maxVal", "code"],
    fields: [
      { path: "code", pattern: "[unclosed" },
      { path: "minVal", exclusiveMin: 10, exclusiveMax: 10 },
      { path: "minVal", lessThanField: "minVal" },
      { path: "minVal", lessThanField: "missingPeer" },
    ],
  });
  expect(bad.diagnostics.filter((d) => d.errorCode === "SC6015").length).toBeGreaterThanOrEqual(3);
  expect(bad.diagnostics.some((d) => d.errorCode === "SC6014")).toBe(true);

  const rendered = renderContractsModule([
    {
      name: "scheduleWindow",
      knownPaths: ["start", "end", "code", "website", "phone", "tags", "retries"],
      fields: [
        { path: "start", required: true, integer: true, exclusiveMin: 0, lessThanOrEqualField: "end" },
        { path: "end", required: true, integer: true, exclusiveMax: 10000 },
        { path: "code", required: true, pattern: "^ORD-[0-9]+$" },
        { path: "website", url: true },
        { path: "phone", phone: true },
        { path: "tags", uniqueItems: true },
        { path: "retries", integer: true, nonNegative: true },
      ],
    },
  ]);
  expect(rendered.diagnostics).toHaveLength(0);
  expect(rendered.code).toContain("const __CRE_1 = new RegExp(");
  const jsCode = new Bun.Transpiler({ loader: "ts" }).transformSync(rendered.code);
  expect(() =>
    verifySelfContainedZeroEvalBundle(jsCode, { label: "contracts.ts", requireSelfContained: false }),
  ).not.toThrow();

  const tmp = await mkdtemp(join(tmpdir(), "supacloud-rich-contract-"));
  try {
    const file = join(tmp, "contracts.ts");
    await writeFile(file, rendered.code, "utf8");
    const mod = await import(pathToFileURL(file).href) as {
      createScheduleWindowContractAspect: () => ((ctx: { input: unknown }, next: () => Promise<unknown>) => Promise<unknown>) & Record<symbol, unknown>;
    };
    const asp = mod.createScheduleWindowContractAspect();
    expect(asp[Symbol.for("supacloud.staticAspectMeta")]).toEqual({
      effectKind: "guard",
      role: "contract",
    });

    const okObj = { ok: true };
    expect(
      await asp(
        {
          input: {
            start: 10,
            end: 20,
            code: "ORD-123",
            website: "https://supacloud.dev",
            phone: "+14155550199",
            tags: ["a", "b"],
            retries: 0,
          },
        },
        async () => okObj,
      ),
    ).toBe(okObj);

    await expect(
      asp(
        { input: { start: 30, end: 20, code: "BAD", tags: ["x", "x"] } },
        async () => okObj,
      ),
    ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("wildcard policy selectors and role:*/wildcard topological ordering", async () => {
  expect(matchAspectWildcardPattern("POST /orders/*", "POST /orders/create")).toBe(true);
  expect(matchAspectWildcardPattern("POST /orders/*", "GET /orders/list")).toBe(false);
  // Default matchMode is literal exact (fail-closed)
  expect(
    matchesAspectPolicy(
      {
        id: "exact-default-policy",
        target: "route",
        aspect: { name: "traceAspect", from: "./aspects" },
        match: { modules: ["order*"], tags: ["tier:*"], operations: ["POST /orders/*"] },
      },
      {
        target: "route",
        moduleName: "orders",
        moduleTags: ["tier:pci"],
        operationName: "POST /orders/submit",
      },
    ),
  ).toBe(false);
  // Opt-in matchMode: "glob" enables `*` wildcard matching
  expect(
    matchesAspectPolicy(
      {
        id: "wild-policy",
        target: "route",
        aspect: { name: "traceAspect", from: "./aspects" },
        match: { matchMode: "glob", modules: ["order*"], tags: ["tier:*"], operations: ["POST /orders/*"] },
      },
      {
        target: "route",
        moduleName: "orders",
        moduleTags: ["tier:pci"],
        operationName: "POST /orders/submit",
      },
    ),
  ).toBe(true);
  expect(() =>
    defineSupacloudConfig({
      aspectPolicies: [
        {
          id: "invalid-match-mode",
          target: "route",
          aspect: { name: "traceAspect", from: "./aspects" },
          match: { matchMode: "regex" as "glob", modules: ["orders"] },
        },
      ],
    }),
  ).toThrow(/match\.matchMode/);

  const dir = await mkdtemp(join(tmpdir(), "supacloud-role-order-"));
  try {
    const src = join(dir, "src");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "aspects.ts"),
      `import { defineStaticAspect } from "./runtime";
export const cacheAspect = defineStaticAspect({ effectKind: "interceptor", role: "read-cache" }, async (_c: unknown, n: () => Promise<unknown>) => n());
export const metricsAspect = defineStaticAspect({ effectKind: "observer", role: "telemetry" }, async (_c: unknown, n: () => Promise<unknown>) => n());
export const guardAspect = defineStaticAspect({ effectKind: "guard", role: "authz" }, async (_c: unknown, n: () => Promise<unknown>) => n());
`,
    );
    await Bun.write(
      join(src, "orders.module.ts"),
      `import { Module, Controller, Get } from "./runtime";
import { cacheAspect, metricsAspect, guardAspect } from "./aspects";

@Controller("/orders")
export class OrdersController {
  @Get("/", { auth: "public", aspects: [cacheAspect, metricsAspect, guardAspect] })
  list() { return []; }
}

@Module({ name: "orders", controllers: [OrdersController] })
export class OrdersModule {}
`,
    );
    const graph = await analyzeProject(src);
    const woven = await resolveDefaultAspects(graph, undefined, src, undefined, {
      metricsAspect: { before: ["*"] },
      guardAspect: { before: ["role:read-cache"] },
    });
    expect(woven.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    const names = woven.graph.modules[0]!.controllers[0]!.routes[0]!.aspects!.map((a) => a.name);
    expect(names).toEqual(["metricsAspect", "guardAspect", "cacheAspect"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("enforces SC4242 experimental-api, SC4243 naming-convention, fabric verify lowering, and SC4230 contracts ratchet", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-arch-complete-"));
  try {
    const src = join(dir, "src");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "beta.module.ts"),
      `import { Module } from "./runtime";
@Module({ name: "beta-api" })
export class BetaModule {}
`,
    );
    await Bun.write(
      join(src, "orders.module.ts"),
      `import { Module, Controller, Post } from "./runtime";
import { BetaModule } from "./beta.module";

@Controller("/orders")
export class OrdersCtrl {
  @Post("/", { auth: "public" })
  create() { return { ok: true }; }
}

@Module({ name: "orders", imports: [BetaModule], controllers: [OrdersCtrl] })
export class OrdersModule {}
`,
    );
    const graph = await analyzeProject(src);
    const lowered = lowerFabricsConfig([
      {
        id: "orders-verify",
        match: { modules: ["orders"] },
        verify: {
          requireOperationAspects: [{ targets: ["route"], methods: ["POST"], requireRoles: ["telemetry"] }],
          namingConventions: [{ target: "controller", suffix: "Controller" }],
        },
      },
    ]);
    const diags = lintArchitectureRules({
      graph,
      rules: [
        { id: "no-beta", kind: "experimental-api", experimentalModules: ["beta-api"], allowModules: ["lab"] },
        ...lowered.architectureRules,
      ],
    });
    expect(diags.some((d) => d.errorCode === "SC4242" && d.fix?.type === "remove_module_import")).toBe(true);
    expect(diags.some((d) => d.errorCode === "SC4241")).toBe(true);
    expect(diags.some((d) => d.errorCode === "SC4243")).toBe(true);

    const ratchet = checkGovernanceRatchet({
      baseConfigSource: `export default { contracts: [{ name: "order", fields: [{ path: "id", required: true }] }] };`,
      currentConfigSource: `export default { contracts: [] };`,
    });
    expect(ratchet.ok).toBe(false);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230")).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("separate job file materialization, colocated fabric weave stripping, divorce equivalence, and aspect-testing contracts/diff", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-divorce-full-"));
  try {
    const src = join(dir, "src");
    await Bun.write(join(src, "runtime.ts"), RUNTIME_SOURCE);
    await Bun.write(
      join(src, "aspects.ts"),
      `import { defineStaticAspect } from "./runtime";
export const jobTraceAspect = defineStaticAspect({ effectKind: "observer", role: "telemetry" }, async (_c: unknown, n: () => Promise<unknown>) => n());
`,
    );
    await Bun.write(
      join(src, "sync.job.ts"),
      `import { Job } from "./runtime";
@Job({ name: "orders.sync", mode: "task" })
export class SyncOrdersJob {}
`,
    );
    await Bun.write(
      join(src, "orders.module.ts"),
      `import { Module, Controller, Get } from "./runtime";
import { SyncOrdersJob } from "./sync.job";

@Controller("/orders")
export class OrdersController {
  @Get("/", { auth: "public" })
  list() { return []; }
}

@Module({
  name: "orders",
  controllers: [OrdersController],
  jobs: [SyncOrdersJob],
  fabric: {
    weave: [{ target: "route", aspect: { name: "jobTraceAspect", from: "./aspects" } }],
  },
})
export class OrdersModule {}
`,
    );
    const beforeRaw = await analyzeProject(src);
    const syncJob = beforeRaw.modules[0]!.jobs!.find((j) => j.className === "SyncOrdersJob")!;
    expect(syncJob.file).toBe("sync.job.ts");
    expect(typeof syncJob.line).toBe("number");

    const beforeWoven = await resolveDefaultAspects(
      beforeRaw,
      { job: [{ name: "jobTraceAspect", from: "./src/aspects" }] },
      src,
    );
    const diffReport = renderAspectDiffPreview(beforeWoven.graph);
    const routeEntry = diffReport.entries.find((e) => e.kind === "route")!;
    expect(routeEntry.executionMode).toBe("monomorphic-unrolled");
    expect(routeEntry.after).toContain("if (observe === undefined && context.kind !== \"command\")");

    // LSP Go-to-Definition on separate @Job file
    const server = new SupaCloudLanguageServer({
      rootDir: src,
      analyze: async () => ({ graph: beforeWoven.graph, diagnostics: [] }),
    });
    const modUri = pathToFileURL(join(src, "orders.module.ts")).toString();
    const modText = await readFile(join(src, "orders.module.ts"), "utf8");
    await server.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: modUri, languageId: "typescript", version: 1, text: modText } },
    });
    const defRes = await server.handleMessage({
      id: 9,
      method: "textDocument/definition",
      params: { textDocument: { uri: modUri }, position: { line: 12, character: 12 } },
    });
    expect((defRes?.result as { uri?: string })?.uri).toBe(pathToFileURL(join(src, "sync.job.ts")).toString());

    // Divorce materializes separate job file and strips colocated fabric.weave
    const divorced = await materializeProjectAspects({
      rootDir: src,
      projectDir: dir,
      defaultAspects: { job: [{ name: "jobTraceAspect", from: "./src/aspects" }] },
      stripConfigPolicies: true,
      dryRun: false,
    });
    expect(divorced.operationsMaterialized).toBe(2);
    expect(await readFile(join(src, "sync.job.ts"), "utf8")).toContain("aspects: [jobTraceAspect]");
    const nextMod = await readFile(join(src, "orders.module.ts"), "utf8");
    expect(nextMod).toContain("aspects: [jobTraceAspect]");
    expect(nextMod).not.toContain("weave:");

    const afterRaw = await analyzeProject(src);
    const afterWoven = await resolveDefaultAspects(afterRaw, undefined, src);
    const eq = verifyAspectDivorceEquivalence(beforeWoven.graph, afterWoven.graph);
    expect(eq).toEqual({ equivalent: true, mismatches: [] });

    // AspectTesting exposes contractsCode and aspectDiff
    const scenario = await runAspectTestScenario({
      files: {
        "src/orders.module.ts": `import { Module } from "@supacloud/app";
@Module({ name: "orders" })
export class OrdersModule {}
`,
      },
      config: {
        contracts: [{ name: "createOrder", fields: [{ path: "amount", required: true, positive: true }] }],
      },
    });
    expect(scenario.ok).toBe(true);
    expect(scenario.contractsCode).toContain("validateCreateOrderContract");
    expect(scenario.aspectDiff.entries).toBeDefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
