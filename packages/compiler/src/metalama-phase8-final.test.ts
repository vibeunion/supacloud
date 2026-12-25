import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyDiagnosticFix,
  checkGovernanceRatchet,
  compileProject,
  computeApplicationCodeMetrics,
  createDiagnosticRepairPlan,
  defineSupacloudConfig,
  inspectApplicationAspects,
  materializeProjectAspects,
  renderAspectDiffPreview,
  scanAspectImmutability,
  SupaCloudLanguageServer,
} from "./index";

const tempDirs: string[] = [];

async function makeTempProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-metalama-phase8-"));
  tempDirs.push(dir);
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "node_modules/@supacloud"), { recursive: true });
  for (const entry of await readdir(join(import.meta.dir, "../node_modules"))) {
    if (entry === "@supacloud") continue;
    await symlink(join(import.meta.dir, "../node_modules", entry), join(dir, "node_modules", entry));
  }
  for (const workspacePackage of ["app", "contracts", "db", "delivery"]) {
    await symlink(join(import.meta.dir, "../../", workspacePackage), join(dir, "node_modules/@supacloud", workspacePackage));
  }
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          experimentalDecorators: true,
          strict: true,
          skipLibCheck: true,
          module: "ESNext",
          moduleResolution: "bundler",
          target: "ES2022",
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
  );
  return dir;
}

afterEach(async () => {
  for (const d of tempDirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

describe("Wave 8 — Metalama Final Compile-Time Convergence & Hard Ceiling Closure", () => {
  test("Slice 1: SC4051 catches unattributed mutable closure state in static aspects while permitting local state, DI ports, and stateful.reason", async () => {
    const diagnostics = await scanAspectImmutability([
      {
        file: "src/aspects/bad-counter.ts",
        content: `
          import { defineStaticAspect } from "@supacloud/app/core";
          let hits = 0;
          const seen = new Map<string, number>();
          export const leakyAspect = defineStaticAspect(
            { effectKind: "observer", role: "telemetry" },
            async (ctx, next) => {
              const localList: string[] = [];
              localList.push("safe");
              hits += 1;
              seen.set("k", hits);
              return await next(ctx);
            },
          );
        `,
      },
      {
        file: "src/aspects/good-aspects.ts",
        content: `
          import { defineStaticAspect, defineInjectableAspect, InjectionToken } from "@supacloud/app/core";
          const STORE = new InjectionToken<{ set(k: string, v: number): void }>("STORE");
          let windowCount = 0;
          export const diPortAspect = defineInjectableAspect(
            { scope: "application", deps: [STORE], effectKind: "observer", role: "telemetry" },
            (store) => async (ctx, next) => {
              store.set("ok", 1);
              return await next(ctx);
            },
          );
          export const auditedStatefulAspect = defineStaticAspect(
            {
              effectKind: "guard",
              role: "backpressure",
              stateful: { reason: "Bounded process-local token bucket counter" },
            },
            async (ctx, next) => {
              windowCount += 1;
              return await next(ctx);
            },
          );
        `,
      },
    ]);

    const sc4051 = diagnostics.filter((d) => d.errorCode === "SC4051");
    expect(sc4051).toHaveLength(2);
    expect(sc4051.every((d) => d.file === "src/aspects/bad-counter.ts")).toBe(true);
    expect(sc4051.map((d) => d.message).join("\n")).toContain("hits");
    expect(sc4051.map((d) => d.message).join("\n")).toContain("seen.set()");
  });

  test("Slices 2, 3 & 4: Colocated @Controller({ fabric: defineControllerFabric(...) }), 8-tier cascade, SC4249 AST code metrics, and SC4052 scoped suppressDiagnostics + QuickFix", async () => {
    const dir = await makeTempProject();
    await writeFile(
      join(dir, "src/aspects.ts"),
      `import { defineStaticAspectFactory } from "@supacloud/app/core";
export const tagHeaderAspect = defineStaticAspectFactory(
  { effectKind: "observer", role: "telemetry", optionsStrategy: "merge" },
  (opts: { readonly tier?: string; readonly ctrl?: boolean; readonly route?: boolean }) =>
    async (ctx, next) => {
      void opts;
      return await next(ctx);
    },
);
`,
    );
    await writeFile(
      join(dir, "src/orders.module.ts"),
      `import { Controller, Get, Module, defineControllerFabric, defineModuleFabric } from "@supacloud/app";
import { tagHeaderAspect } from "./aspects";

const ordersCtrlFabric = defineControllerFabric({
  verify: {
    codeMetrics: {
      maxCyclomaticComplexity: 2,
      maxHandlerParameters: 2,
    },
  },
  weave: [
    {
      id: "ctrl-tag",
      aspect: tagHeaderAspect({ tier: "controllerFabric", ctrl: true }),
      httpMethods: ["GET"],
    },
  ],
});

@Controller({
  path: "/orders",
  fabric: ordersCtrlFabric,
})
export class OrdersController {
  @Get("/simple", {
    aspects: [tagHeaderAspect({ tier: "route", route: true })],
    suppressDiagnostics: [{ code: "SC4249", reason: "Stale suppression to test SC4052 quickfix" }],
  })
  listSimple() {
    return { ok: true };
  }

  @Get("/complex")
  listComplex() {
    const a = Math.random();
    if (a > 0.8) return { tier: "high" };
    if (a > 0.5) return { tier: "mid" };
    return { tier: "low" };
  }

  @Get("/suppressed-complex", {
    suppressDiagnostics: [{ code: "SC4249", reason: "Legacy report handler scheduled for Q2 split" }],
  })
  listSuppressedComplex() {
    const a = Math.random();
    if (a > 0.8) return { tier: "high" };
    if (a > 0.5) return { tier: "mid" };
    return { tier: "low" };
  }
}

@Module({
  name: "orders",
  tags: ["type:feature"],
  fabric: defineModuleFabric({
    weave: [
      {
        id: "mod-tag",
        target: "route",
        aspect: tagHeaderAspect({ tier: "moduleFabric" }),
      },
    ],
  }),
  controllers: [OrdersController],
})
export class OrdersModule {}
`,
    );

    const compiled = await compileProject({
      rootDir: join(dir, "src"),
      outDir: join(dir, "generated"),
    });

    // 1. Verify 8-tier optionsStrategy: "merge" cascade (moduleFabric -> controllerFabric -> route)
    const mod = compiled.graph.modules.find((m) => m.name === "orders")!;
    const ctrl = mod.controllers[0]!;
    const simpleRoute = ctrl.routes.find((r) => r.handler === "listSimple")!;
    const complexRoute = ctrl.routes.find((r) => r.handler === "listComplex")!;
    expect(simpleRoute.aspects?.[0]?.factoryArgs?.[0]).toEqual({
      tier: "route",
      ctrl: true,
      route: true,
    });
    expect(complexRoute.aspects?.[0]?.declaredBy).toBe("controllerFabric");
    expect(complexRoute.aspects?.[0]?.factoryArgs?.[0]).toEqual({
      tier: "controllerFabric",
      ctrl: true,
    });

    // 2. Verify SC4249 fired ONLY on /complex (unsuppressed) and NOT on /suppressed-complex or /simple!
    const sc4246 = compiled.diagnostics.filter((d) => d.errorCode === "SC4249");
    expect(sc4246).toHaveLength(1);
    expect(sc4246[0]!.message).toContain("listComplex");
    expect(sc4246[0]!.message).toContain("cyclomatic complexity 3");

    // 3. Verify SC4052 fired as stale warning on /simple with remove_diagnostic_suppression QuickFix!
    const sc4052 = compiled.diagnostics.filter((d) => d.errorCode === "SC4052");
    expect(sc4052).toHaveLength(1);
    expect(sc4052[0]!.severity).toBe("warn");
    expect(sc4052[0]!.message).toContain("listSimple");
    expect(sc4052[0]!.fix?.type).toBe("remove_diagnostic_suppression");

    const repairs = createDiagnosticRepairPlan(sc4052);
    expect(repairs[0]?.readiness).toBe("preview");
    const fixed = await applyDiagnosticFix(sc4052[0]!.fix!, {
      rootDir: join(dir, "src"),
      dryRun: true,
    });
    expect(fixed.changed).toBe(true);
    expect(fixed.content).not.toContain("Stale suppression to test SC4052 quickfix");
    expect(fixed.content).toContain("Legacy report handler scheduled for Q2 split");

    // 4. Verify diff preview, inspection, metrics report, and materialize --strip-config
    const diff = renderAspectDiffPreview(compiled.graph);
    expect(diff.entries.some((e) => e.after.includes("controllerFabric") || e.after.includes("tagHeaderAspect"))).toBe(true);
    const inspection = inspectApplicationAspects(compiled.graph);
    expect(inspection.operations.length).toBeGreaterThan(0);
    expect(inspection.aspectPolicies?.some((p) => p.id.includes("ctrl-tag"))).toBe(true);

    const metrics = await computeApplicationCodeMetrics({
      graph: compiled.graph,
      sourceFiles: [{ file: "orders.module.ts", content: await readFile(join(dir, "src/orders.module.ts"), "utf8") }],
    });
    expect(metrics.totals.maxCyclomaticComplexity).toBe(3);

    const materialized = await materializeProjectAspects({
      projectDir: dir,
      rootDir: join(dir, "src"),
      stripConfigPolicies: true,
      dryRun: true,
    });
    expect(materialized.operationsMaterialized).toBeGreaterThan(0);
    expect(materialized.files.some((f) => f.changed)).toBe(true);
  });

  test("Slice 4 & 5: Non-suppressible safety codes fail closed with error SC4052; ContractValidatorSpec.target.command validates SC6014/SC6015; READ_CACHE_STORE === READ_CACHE_STORE_PORT unifies DI", async () => {
    const dir = await makeTempProject();
    await writeFile(
      join(dir, "src/trades.module.ts"),
      `import { Command, Controller, Get, Injectable, Module, Post } from "@supacloud/app";
import { READ_CACHE_STORE, createInMemoryReadCacheStore, readCacheAspect } from "@supacloud/app/aspects";
import { Type } from "typebox";

export const PlaceTradeInput = Type.Object({
  symbol: Type.String(),
  quantity: Type.Number(),
});
export const PlaceTradeOutput = Type.Object({
  tradeId: Type.String(),
});

@Injectable()
@Command({
  name: "trades.place",
  permission: "trades:place",
  transaction: "required",
  idempotency: "required",
  audit: "trades.placed",
  input: PlaceTradeInput,
  output: PlaceTradeOutput,
})
export class PlaceTradeCommand {
  async execute(input: { symbol: string; quantity: number }) {
    return { tradeId: input.symbol };
  }
}

@Controller("/trades")
export class TradesController {
  @Get("/quotes", {
    auth: "authenticated",
    tags: ["quotes"],
    aspects: [readCacheAspect({ ttlMs: 5000, includeKeyFields: ["symbol"], excludeKeyFields: ["nonce"] })],
  })
  getQuotes() {
    return [];
  }

  @Post("/place", {
    command: PlaceTradeCommand,
    body: PlaceTradeInput,
    responses: { 200: PlaceTradeOutput },
  })
  place() {
    return { tradeId: "t1" };
  }
}

@Module({
  name: "trades",
  tags: ["type:feature"],
  providers: [
    PlaceTradeCommand,
    { provide: READ_CACHE_STORE, useValue: createInMemoryReadCacheStore() },
  ],
  controllers: [TradesController],
})
export class TradesModule {}
`,
    );

    const cfg = defineSupacloudConfig({
      contracts: [
        {
          name: "placeTrade",
          target: { module: "trades", command: "trades.place" },
          fields: [
            { path: "quantity", phase: "precondition", positive: true },
            { path: "nonExistentField", phase: "precondition", required: true },
            { path: "quantity", phase: "precondition", email: true },
            { path: "tradeId", phase: "postcondition", notEmpty: true },
          ],
        },
      ],
    });

    const compiled = await compileProject({
      rootDir: join(dir, "src"),
      outDir: join(dir, "generated"),
      contracts: cfg.contracts,
    });

    // Providing READ_CACHE_STORE satisfies readCacheAspect (READ_CACHE_STORE_PORT) with zero SC2001/SC2009 errors!
    expect(compiled.diagnostics.filter((d) => d.errorCode === "SC2001" || d.errorCode === "SC2009")).toEqual([]);
    // And readCacheAspect defaults varyBy to "tenant", so zero SC4044 errors!
    expect(compiled.diagnostics.filter((d) => d.errorCode === "SC4044")).toEqual([]);

    // ContractValidatorSpec.target.command caught SC6014 (nonExistentField) and SC6015 (email on numeric quantity)!
    expect(compiled.diagnostics.some((d) => d.errorCode === "SC6014" && d.message.includes("nonExistentField"))).toBe(true);
    expect(compiled.diagnostics.some((d) => d.errorCode === "SC6015" && d.message.includes("quantity"))).toBe(true);

    // Non-suppressible safety invariant (e.g. SC4044) fails closed with error SC4052
    await writeFile(
      join(dir, "src/forbidden-suppress.module.ts"),
      `import { Module } from "@supacloud/app";
@Module({
  name: "bad-suppress",
  suppressDiagnostics: [{ code: "SC4044", reason: "Attempt to bypass tenant cache isolation" }],
})
export class BadSuppressModule {}
`,
    );
    const blocked = await compileProject({
      rootDir: join(dir, "src"),
      outDir: join(dir, "generated"),
    });
    const forbiddenSc4052 = blocked.diagnostics.find(
      (d) => d.errorCode === "SC4052" && d.file?.includes("forbidden-suppress"),
    );
    expect(forbiddenSc4052?.severity).toBe("error");
    expect(blocked.written).toEqual([]);

    // Ratchet detects newly added suppressDiagnostics and relaxed codeMetrics
    const ratchet = checkGovernanceRatchet({
      baseConfigSource: 'export default defineSupacloudConfig({ fabrics: [{ id: "core", verify: { codeMetrics: { maxCyclomaticComplexity: 5 } } }] });',
      currentConfigSource: 'export default defineSupacloudConfig({ fabrics: [{ id: "core", verify: { codeMetrics: { maxCyclomaticComplexity: 12 } } }] });',
      baseGraph: { modules: [], externalTokens: [] },
      currentGraph: blocked.graph,
    });
    expect(ratchet.ok).toBe(false);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("codeMetrics"))).toBe(true);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4233" && d.message.includes("suppressDiagnostics"))).toBe(true);

    // Live LSP exposes defineControllerFabric completion
    const lsp = new SupaCloudLanguageServer({ rootDir: join(dir, "src") });
    const completionResp = await lsp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "textDocument/completion",
      params: {
        textDocument: { uri: pathToFileURL(join(dir, "src/trades.module.ts")).toString() },
        position: { line: 0, character: 0 },
      },
    });
    const completionItems = ((completionResp?.result as { items?: Array<{ label: string }> } | undefined)?.items) ?? [];
    expect(completionItems.some((c) => c.label === "defineControllerFabric")).toBe(true);
    await lsp.dispose();
  });
});
