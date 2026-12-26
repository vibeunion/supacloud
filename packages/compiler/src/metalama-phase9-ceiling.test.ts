import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeProject } from "./analyze";
import { lintArchitectureRules } from "./architecture-governance";
import { renderAspectDiffPreview } from "./aspect-diff";
import { scanUnusedProjectStaticAspects } from "./aspect-immutability";
import { compileProject } from "./compile";
import { lowerFabricsConfig } from "./config";
import { collectEffectiveContractSpecs, validateContractsAgainstGraph } from "./contract-codegen";
import { resolveDefaultAspects } from "./default-aspects";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { computeContractStageSignature, createSemanticSnapshot, diffSemanticSnapshots } from "./semantic";

const tempDirs: string[] = [];

async function makeTempProject(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "node_modules/@supacloud"), { recursive: true });
  for (const entry of await readdir(join(import.meta.dir, "../node_modules"))) {
    if (entry === "@supacloud") continue;
    await symlink(join(import.meta.dir, "../node_modules", entry), join(dir, "node_modules", entry));
  }
  for (const workspacePackage of ["app", "contracts", "db", "delivery"]) {
    await symlink(
      join(import.meta.dir, "../../", workspacePackage),
      join(dir, "node_modules/@supacloud", workspacePackage),
    );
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

describe("Metalama Wave 9 — Compile-Time Ceiling Closure", () => {
  test("Slice 1: colocated & config contracts auto-weave into generated/application.ts with role=contract, live execution Object.is identity, and SC6014 schema verification", async () => {
    const dir = await makeTempProject("sc-wave9-contracts-");
    const src = join(dir, "src");
    const out = join(dir, "generated");

    await writeFile(
      join(src, "orders.schemas.ts"),
      `import { Type } from "typebox";
export const PlaceOrderInput = Type.Object({
  qty: Type.Integer(),
  maxQty: Type.Integer(),
});
export const PlaceOrderOutput = Type.Object({
  orderId: Type.String(),
});
`,
    );

    await writeFile(
      join(src, "orders.module.ts"),
      `import { Command, Controller, Get, Job, Module, Post } from "@supacloud/app";
import { PlaceOrderInput, PlaceOrderOutput } from "./orders.schemas";

@Command({
  name: "orders.place",
  permission: "orders:write",
  audit: "orders.placed",
  idempotency: "required",
  transaction: "required",
  input: PlaceOrderInput,
  output: PlaceOrderOutput,
  contracts: [
    { path: "qty", positive: true, lessThanOrEqualField: "maxQty" },
    { path: "orderId", phase: "postcondition", notEmpty: true },
  ],
})
export class PlaceOrderCommand {
  async execute(input: { qty: number; maxQty: number }) {
    return { orderId: \`ord_\${input.qty}\` };
  }
}

@Job({
  name: "orders.settle",
  idempotency: "required",
  input: PlaceOrderInput,
  output: PlaceOrderOutput,
})
export class SettleOrdersJob {
  async run(input: { qty: number }) {
    return { orderId: \`job_\${input.qty}\` };
  }
}

@Controller("/orders")
export class OrdersController {
  @Get("/quote", {
    query: PlaceOrderInput,
    responses: { 200: PlaceOrderOutput },
    contracts: [{ path: "qty", min: 1 }],
  })
  async quote() {
    return { orderId: "quote_1" };
  }

  @Post("/", {
    command: PlaceOrderCommand,
    body: PlaceOrderInput,
    responses: { 200: PlaceOrderOutput },
  })
  async place() {
    return { orderId: "ord_1" };
  }
}

@Module({
  name: "orders",
  controllers: [OrdersController],
  commands: [PlaceOrderCommand],
  jobs: [SettleOrdersJob],
})
export class OrdersModule {}
`,
    );

    const compiled = await compileProject({
      rootDir: src,
      outDir: out,
      strict: false,
      effect: { requireRouteEffects: false },
      contracts: [
        {
          name: "settleJobGuard",
          target: { module: "orders", job: "orders.settle" },
          fields: [{ path: "qty", positive: true }],
        },
        {
          name: "manualOnlyGuard",
          target: { module: "orders", job: "orders.settle" },
          autoWeave: false,
          fields: [{ path: "maxQty", positive: true }],
        },
      ],
    });

    const errors = compiled.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toEqual([]);

    const appCode = await readFile(join(out, "application.ts"), "utf8");
    const contractsCode = await readFile(join(out, "contracts.ts"), "utf8");
    expect(contractsCode).toContain('role: "contract" as const');
    expect(contractsCode).toContain("export function createInline_orders_OrdersController_quoteContractAspect()");
    expect(contractsCode).toContain("export function createInline_orders_cmd_PlaceOrderCommandContractAspect()");
    expect(contractsCode).toContain("export function createSettleJobGuardContractAspect()");
    expect(appCode).toContain('from "./contracts"');
    expect(appCode).toContain("createInline_orders_OrdersController_quoteContractAspect()");
    expect(appCode).toContain("createInline_orders_cmd_PlaceOrderCommandContractAspect()");
    expect(appCode).toContain("createSettleJobGuardContractAspect()");
    expect(appCode).not.toContain("createManualOnlyGuardContractAspect");

    // Execute compiled contract aspect directly: verify Object.is result identity & precondition/postcondition enforcement
    const contractsMod = await import(pathToFileURL(join(out, "contracts.ts")).href);
    const cmdContractAspect = contractsMod.createInline_orders_cmd_PlaceOrderCommandContractAspect();
    const exactResult = Object.freeze({ orderId: "ord_7" });
    const returned = await cmdContractAspect({ input: { qty: 3, maxQty: 5 } }, async () => exactResult);
    expect(Object.is(returned, exactResult)).toBe(true);

    await expect(
      cmdContractAspect({ input: { qty: 9, maxQty: 5 } }, async () => exactResult),
    ).rejects.toMatchObject({ code: "ASPECT_PRECONDITION_FAILED" });

    await expect(
      cmdContractAspect({ input: { qty: 3, maxQty: 5 } }, async () => ({ orderId: "   " })),
    ).rejects.toMatchObject({ code: "ASPECT_POSTCONDITION_FAILED" });

    const diffPreview = renderAspectDiffPreview(compiled.graph, { target: "GET /orders/quote" });
    expect(diffPreview.entries[0]?.executionMode).toBe("monomorphic-unrolled");
    expect(diffPreview.entries[0]?.after).toContain("role=contract");

    // Verify SC6014 unknown field path on colocated inline contract
    await writeFile(
      join(src, "orders.module.ts"),
      (await readFile(join(src, "orders.module.ts"), "utf8")).replace(
        'contracts: [{ path: "qty", min: 1 }]',
        'contracts: [{ path: "nonExistentField", min: 1 }]',
      ),
    );
    const rawBad = await analyzeProject(src);
    const badSpecs = collectEffectiveContractSpecs(rawBad);
    const badDiags = validateContractsAgainstGraph(badSpecs, rawBad);
    expect(badDiags.some((d) => d.errorCode === "SC6014" && d.file === "orders.module.ts")).toBe(true);
  });

  test("Slice 2: conflictsWith (SC4053), streaming read-cache eligibility (SC4035 + ifEligible), and rich target contracts (SC4036)", async () => {
    const dir = await makeTempProject("sc-wave9-mutex-");
    const src = join(dir, "src");

    await writeFile(
      join(src, "aspects.ts"),
      `import { defineStaticAspect } from "@supacloud/app";

export const jwtAuthAspect = defineStaticAspect(
  { role: "authz", effectKind: "guard", conflictsWith: ["apiKeyAuthAspect"] },
  async (_ctx, next) => await next(),
);

export const apiKeyAuthAspect = defineStaticAspect(
  { role: "authz", effectKind: "guard" },
  async (_ctx, next) => await next(),
);

export const strictMutationGuard = defineStaticAspect(
  {
    role: "custom",
    effectKind: "guard",
    requireTargetContract: {
      requireInputSchema: true,
      requireIdempotency: true,
      requireTransaction: true,
    },
  },
  async (_ctx, next) => await next(),
);
`,
    );

    await writeFile(
      join(src, "stream.module.ts"),
      `import { Type } from "typebox";
import { Command, Controller, Get, Module, Post, Sse, readCacheAspect } from "@supacloud/app";
import { apiKeyAuthAspect, jwtAuthAspect, strictMutationGuard } from "./aspects";

export const EventChunk = Type.Object({ ok: Type.Boolean() });

@Command({
  name: "stream.weakCmd",
  transaction: "none",
  idempotency: "none",
  aspects: [strictMutationGuard],
})
export class WeakCommand {
  async execute() {
    return { ok: true };
  }
}

@Controller("/events")
export class EventsController {
  @Sse("/live", {
    sse: EventChunk,
    aspects: [readCacheAspect({ ttlSeconds: 30 })],
  })
  async *live() {
    yield { ok: true };
  }

  @Get("/items", {
    responses: { 200: EventChunk },
    aspects: [jwtAuthAspect, apiKeyAuthAspect],
  })
  async items() {
    return { ok: true };
  }

  @Post("/weak", { command: WeakCommand })
  async runWeak() {
    return { ok: true };
  }
}

@Module({
  name: "stream",
  tags: ["domain:events"],
  controllers: [EventsController],
  commands: [WeakCommand],
})
export class StreamModule {}
`,
    );

    const raw = await analyzeProject(src);
    const lowered = lowerFabricsConfig([
      {
        id: "auto-cache",
        weave: [
          {
            target: "route",
            httpMethods: ["GET"],
            ifEligible: true,
            aspect: { name: "readCacheAspect", from: "@supacloud/app", args: [{ ttlSeconds: 30 }] },
          },
        ],
      },
    ]);
    const woven = await resolveDefaultAspects(raw, undefined, src, lowered.aspectPolicies);

    expect(
      woven.diagnostics.some(
        (d) => d.errorCode === "SC4035" && d.message.includes("forbidStreaming") && d.message.includes("/events/live"),
      ),
    ).toBe(true);
    const itemsRoute = woven.graph.modules[0]?.controllers[0]?.routes.find((r) => r.handler === "items");
    expect(itemsRoute?.aspects?.some((a) => a.name === "readCacheAspect")).toBe(true);

    const mutexDiag = woven.diagnostics.find((d) => d.errorCode === "SC4053");
    expect(mutexDiag).toBeDefined();
    expect(mutexDiag?.fix?.type).toBe("remove_explicit_aspect");

    expect(
      woven.diagnostics.some((d) => d.errorCode === "SC4036" && d.message.includes("requireInputSchema")),
    ).toBe(true);
  });

  test("Slice 3: layer-architecture DAG enforcement (SC4250) and unwoven project static aspect detection (SC4054)", async () => {
    const dir = await makeTempProject("sc-wave9-layers-");
    const src = join(dir, "src");

    const orphanCode = `import { defineStaticAspect } from "@supacloud/app";
export const orphanAuditAspect = defineStaticAspect(
  { role: "audit", effectKind: "observer" },
  async (_ctx, next) => await next(),
);
`;
    await writeFile(join(src, "orphan.aspect.ts"), orphanCode);

    await writeFile(
      join(src, "layers.module.ts"),
      `import { Injectable, Module } from "@supacloud/app";

@Injectable()
export class UiPresenter {}

@Module({
  name: "ui-web",
  tags: ["layer:presentation"],
  providers: [UiPresenter],
  exports: [UiPresenter],
})
export class UiWebModule {}

@Module({
  name: "core-domain",
  tags: ["layer:domain"],
  imports: [UiWebModule],
})
export class CoreDomainModule {}
`,
    );

    const graph = await analyzeProject(src);
    const archDiags = lintArchitectureRules({
      graph,
      rules: [
        {
          id: "clean-layers",
          kind: "layer-architecture",
          layers: [
            { name: "presentation", matchTags: ["layer:presentation"], mayDependOnLayers: ["application", "domain"] },
            { name: "application", matchTags: ["layer:application"], mayDependOnLayers: ["domain"] },
            { name: "domain", matchTags: ["layer:domain"], mayDependOnLayers: [] },
          ],
        },
      ],
    });

    const layerViolation = archDiags.find((d) => d.errorCode === "SC4250");
    expect(layerViolation).toBeDefined();
    expect(layerViolation?.message).toContain('layer "domain" module "core-domain" cannot depend on layer "presentation" module "ui-web"');
    expect(layerViolation?.fix?.type).toBe("remove_module_import");

    const unusedDiags = await scanUnusedProjectStaticAspects({
      graph,
      sourceFiles: [{ file: "orphan.aspect.ts", content: orphanCode }],
    });
    expect(unusedDiags).toHaveLength(1);
    expect(unusedDiags[0]?.errorCode).toBe("SC4054");
    expect(unusedDiags[0]?.severity).toBe("warn");
    expect(unusedDiags[0]?.message).toContain("orphanAuditAspect");
  });

  test("Slice 4: SemanticSnapshot & GovernanceRatchet close @Command schema (SC4234), colocated contracts, TypeFabric weave, and layer-architecture (SC4230)", async () => {
    const baseDir = await makeTempProject("sc-wave9-ratchet-base-");
    const currDir = await makeTempProject("sc-wave9-ratchet-curr-");
    const baseSrc = join(baseDir, "src");
    const currSrc = join(currDir, "src");

    await writeFile(
      join(baseSrc, "mod.ts"),
      `import { Type } from "typebox";
import { Command, Controller, Get, Module, defineControllerFabric } from "@supacloud/app";

export const CmdIn = Type.Object({ amount: Type.Number({ minimum: 10 }) });
export const CmdOut = Type.Object({ id: Type.String() });

@Command({
  name: "billing.charge",
  permission: "billing:write",
  transaction: "required",
  idempotency: "required",
  input: CmdIn,
  output: CmdOut,
  contracts: [{ path: "amount", positive: true }],
})
export class ChargeCommand {
  async execute() { return { id: "1" }; }
}

@Controller({
  path: "/billing",
  fabric: defineControllerFabric({
    weave: [
      { id: "trace", aspect: { name: "createOtelAspect", from: "@supacloud/app" } },
      { id: "metrics", aspect: { name: "createMetricsAspect", from: "@supacloud/app" } },
    ],
  }),
})
export class BillingController {
  @Get("/ping")
  ping() { return { ok: true }; }
}

@Module({ name: "billing", controllers: [BillingController], commands: [ChargeCommand] })
export class BillingModule {}
`,
    );

    await writeFile(
      join(currSrc, "mod.ts"),
      `import { Type } from "typebox";
import { Command, Controller, Get, Module, defineControllerFabric } from "@supacloud/app";

export const CmdIn = Type.Object({ amount: Type.Number({ minimum: 1 }) });
export const CmdOut = Type.Object({ id: Type.String() });

@Command({
  name: "billing.charge",
  permission: "billing:write",
  transaction: "required",
  idempotency: "required",
  input: CmdIn,
  output: CmdOut,
})
export class ChargeCommand {
  async execute() { return { id: "1" }; }
}

@Controller({
  path: "/billing",
  fabric: defineControllerFabric({
    weave: [
      { id: "trace", aspect: { name: "createOtelAspect", from: "@supacloud/app" } },
    ],
  }),
})
export class BillingController {
  @Get("/ping")
  ping() { return { ok: true }; }
}

@Module({ name: "billing", controllers: [BillingController], commands: [ChargeCommand] })
export class BillingModule {}
`,
    );

    const baseGraph = await analyzeProject(baseSrc);
    const currGraph = await analyzeProject(currSrc);

    // SemanticSnapshot & computeContractStageSignature capture command schemas, contracts, and controller.fabric
    expect(computeContractStageSignature(baseGraph)).not.toBe(computeContractStageSignature(currGraph));
    const diff = diffSemanticSnapshots(createSemanticSnapshot(baseGraph), createSemanticSnapshot(currGraph));
    expect(diff.changes.some((c) => c.category === "command")).toBe(true);
    expect(diff.changes.some((c) => c.category === "module")).toBe(true);

    const ratchet = checkGovernanceRatchet({
      baseGraph,
      currentGraph: currGraph,
      baseConfigSource: `export default defineSupacloudConfig({
        architectureRules: [{
          id: "layers",
          kind: "layer-architecture",
          layers: [
            { name: "presentation", mayDependOnLayers: ["domain"] },
            { name: "domain", mayDependOnLayers: [] },
          ],
        }],
      });`,
      currentConfigSource: `export default defineSupacloudConfig({
        architectureRules: [{
          id: "layers",
          kind: "layer-architecture",
          layers: [
            { name: "presentation", mayDependOnLayers: ["domain"] },
            { name: "domain", mayDependOnLayers: ["presentation"] },
          ],
        }],
      });`,
    });

    expect(ratchet.ok).toBe(false);
    // 1) SC4234 on @Command input schema minimum lowered 10 -> 1
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4234" && d.message.includes("command:billing.billing.charge"))).toBe(true);
    // 2) SC4230 on colocated contracts removed from @Command
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("colocated contracts"))).toBe(true);
    // 3) SC4230 on @Controller({ fabric }) weave("metrics") dropped
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("weave(metrics)"))).toBe(true);
    // 4) SC4230 on layer-architecture mayDependOnLayers widened
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("mayDependOnLayers"))).toBe(true);
  });
});
