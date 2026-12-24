import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createApplicationDevelopmentContext,
  parseApplicationDevelopmentContext,
} from "./application-development";
import { compileProject } from "./compile";
import {
  compileOptionsFromConfig,
  defineSupacloudConfig,
  lowerFabricsConfig,
  type SupaCloudConfig,
} from "./config";
import { serializedExecutionSnapshot } from "./execution-snapshot";
import { writeFixtureProject } from "./fixtures/helpers";
import { FIXTURE_TSCONFIG, RUNTIME_SOURCE } from "./fixtures/runtime-source";
import { createIncrementalCompiler } from "./incremental";
import {
  createExecutionPlans,
  formatAspectInspectionText,
  inspectApplicationAspects,
} from "./inspect";
import { SupaCloudLanguageServer, renderExpandedStaticPipeline } from "./lsp";
import { lintSplinterRules } from "./rls-index-lint";
import {
  extractStaticSqlQueriesFromSource,
  pgParamTypeToTsType,
  pgTypeOidToTsType,
  renderTypedSqlQueriesModule,
  verifySqlQueriesAgainstPostgres,
} from "./sql-prepare-verify";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const SIMPLE_CONTRACT_HELPERS = `
export type Static<T> = T extends { __type: infer U } ? U : unknown;
export const Type = {
  Object: <T extends Record<string, unknown>>(props: T) => ({ kind: "object", props }) as unknown as { __type: { [K in keyof T]: unknown } },
  String: () => ({ kind: "string" }) as unknown as { __type: string },
  Boolean: () => ({ kind: "boolean" }) as unknown as { __type: boolean },
};
`;

const METALAMA_ASPECTS_SOURCE = `
export const callLog: string[] = [];

export async function otelOuterAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("otel:" + ctx.name);
  return await next();
}

export async function rateLimitAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("ratelimit:" + ctx.name);
  return await next();
}

export async function pciRedactionAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("pci-redact:" + ctx.name);
  return await next();
}

export async function readCacheAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("read-cache:" + ctx.name);
  return await next();
}

export async function externalRetryAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("ext-retry:" + ctx.name);
  return await next();
}
`;

async function writeMetalamaFixture(root: string, options?: { illegalPciImport?: boolean }): Promise<void> {
  await writeFixtureProject(root, {
    "tsconfig.json": FIXTURE_TSCONFIG,
    "src/runtime.ts": RUNTIME_SOURCE + SIMPLE_CONTRACT_HELPERS + `
export type Effect<A, E, R> = { readonly _effect: A; readonly _error?: E; readonly _requirements?: R };
export function Job(_options?: Record<string, unknown>) {
  return (_target: unknown) => {};
}
`,
    "src/legacy/raw-http.ts": `export const rawHttp = () => "forbidden-in-pci";\n`,
    "src/aspects/metalama.ts": METALAMA_ASPECTS_SOURCE,
    "src/features/payments/payments.module.ts": `
import { Body, Command, Controller, Get, Injectable, Module, Post, Type, type Effect } from "../../runtime";
${options?.illegalPciImport ? 'import { rawHttp } from "../../legacy/raw-http";\nvoid rawHttp;\n' : ""}
import { otelOuterAspect } from "../../aspects/metalama";

const PayInput = Type.Object({ amount: Type.String() });
const PayOk = Type.Object({ ok: Type.Boolean() });
export { PayInput, PayOk };

@Injectable()
@Command({
  name: "payments.charge",
  permission: "payments:charge",
  transaction: "required",
  idempotency: "required",
  audit: "payments.charged",
})
export class ChargePaymentCommand {
  async execute() {
    return { ok: true };
  }
}

@Controller("/payments")
export class PaymentsController {
  @Post("/", {
    body: PayInput,
    responses: { 200: PayOk },
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
    command: ChargePaymentCommand,
    permission: "payments:charge",
    idempotency: "required",
    // Explicit aspect placed inner in source, but topological before: ["rateLimitAspect"] hoists it outermost!
    aspects: [otelOuterAspect],
  })
  charge(@Body() _body: { amount: string }): Effect<{ ok: boolean }, never, never> {
    return { _effect: { ok: true } };
  }

  @Get("/status", {
    responses: { 200: PayOk },
    effect: false,
    auth: "authenticated",
  })
  async status() {
    return { ok: true };
  }

  @Get("/public-ping", {
    responses: { 200: PayOk },
    effect: false,
    auth: "public",
  })
  async publicPing() {
    return { ok: true };
  }
}

@Module({
  name: "payments",
  tags: ["type:feature", "tier:pci"],
  providers: [ChargePaymentCommand],
  controllers: [PaymentsController],
  commands: [ChargePaymentCommand],
})
export class PaymentsModule {}
`,
    "src/features/catalog/catalog.module.ts": `
import { Controller, Get, Module, Type } from "../../runtime";
import { rawHttp } from "../../legacy/raw-http";
void rawHttp;

const CatOk = Type.Object({ ok: Type.Boolean() });
export { CatOk };

@Controller("/catalog")
export class CatalogController {
  @Get("/items", {
    responses: { 200: CatOk },
    effect: false,
  })
  async list() {
    return { ok: true };
  }
}

@Module({
  name: "catalog",
  tags: ["type:feature"],
  controllers: [CatalogController],
})
export class CatalogModule {}
`,
    "src/app.module.ts": `
import { Module } from "./runtime";
import { CatalogModule } from "./features/catalog/catalog.module";
import { PaymentsModule } from "./features/payments/payments.module";

@Module({
  name: "app",
  tags: ["type:app"],
  imports: [PaymentsModule, CatalogModule],
})
export class AppModule {}
`,
  });
}

describe("Metalama-style Unified Fabrics, Topological Aspect Ordering (SC4034), and Target Eligibility (SC4035)", () => {
  test("unifies match -> verify + weave in fabrics, applies topological before/after ordering, and preserves delivery wire contracts", async () => {
    const root = await makeTempDir("metalama-fabric-ok-");
    await writeMetalamaFixture(root);

    const supacloudCfg = defineSupacloudConfig({
      governance: "starter",
      root: "src",
      outDir: "generated",
      generateClient: false,
      generateOpenApi: false,
      generatePermissions: false,
      typeSafety: { exclude: ["runtime.ts", "legacy/raw-http.ts"] },
      aspectRules: {
        otelOuterAspect: {
          before: ["rateLimitAspect", "pciRedactionAspect"],
        },
        readCacheAspect: {
          after: ["pciRedactionAspect"],
          eligibility: {
            allowedTargets: ["route"],
            httpMethods: ["GET", "HEAD"],
            readOnlyOnly: true,
          },
        },
      },
      fabrics: [
        {
          id: "pci-compliance",
          match: { tags: ["tier:pci"] },
          verify: {
            forbidImports: ["legacy/raw-http"],
            requireCommandGovernance: {
              requirePermission: true,
              requireAudit: true,
              requireIdempotency: true,
              requireAspects: ["pciRedactionAspect"],
            },
            forbidControllerWriteSql: true,
            forbidUnguardedMutationRoute: true,
            severity: "error",
          },
          weave: [
            {
              id: "pci-route-ratelimit",
              target: "route",
              aspect: { name: "rateLimitAspect", from: "./src/aspects/metalama.ts" },
            },
            {
              id: "pci-route-redact",
              target: "route",
              aspect: { name: "pciRedactionAspect", from: "./src/aspects/metalama.ts" },
              after: ["rateLimitAspect"],
            },
            {
              id: "pci-get-cache",
              target: "route",
              operations: ["GET /payments/status"],
              aspect: { name: "readCacheAspect", from: "./src/aspects/metalama.ts" },
            },
            {
              id: "pci-cmd-redact",
              target: "command",
              aspect: { name: "pciRedactionAspect", from: "./src/aspects/metalama.ts" },
            },
          ],
        },
      ],
      architectureRules: [
        {
          id: "no-unowned-src-files",
          kind: "forbid-unowned-src-files",
          allowPaths: ["app.module.ts", "runtime.ts", "aspects/", "legacy/"],
          severity: "error",
        },
      ],
    });

    const lowered = lowerFabricsConfig(supacloudCfg.fabrics!);
    expect(lowered.architectureRules.map((r) => r.id)).toEqual([
      "fabric:pci-compliance:forbid-import:0",
      "fabric:pci-compliance:require-command-governance",
      "fabric:pci-compliance:forbid-controller-write-sql",
      "fabric:pci-compliance:forbid-unguarded-mutation-route",
    ]);

    const cfg = compileOptionsFromConfig(supacloudCfg, root);
    const compiled = await compileProject(cfg);
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const plans = createExecutionPlans(compiled.graph);
    const postPayPlan = plans.find((p) => p.kind === "route" && p.name === "POST /payments");
    // Explicit `otelOuterAspect` was hoisted BEFORE fabric policies `rateLimitAspect` -> `pciRedactionAspect`!
    expect(postPayPlan?.aspectProvenance).toEqual([
      {
        name: "otelOuterAspect",
        binding: "explicit",
        declaredBy: "route",
        boundary: "route",
      },
      {
        name: "rateLimitAspect",
        binding: "policy",
        declaredBy: "fabrics",
        boundary: "route",
        policyId: "pci-route-ratelimit",
        fabricId: "pci-compliance",
      },
      {
        name: "pciRedactionAspect",
        binding: "policy",
        declaredBy: "fabrics",
        boundary: "route",
        policyId: "pci-route-redact",
        fabricId: "pci-compliance",
      },
      {
        name: "pciRedactionAspect",
        binding: "policy",
        declaredBy: "fabrics",
        boundary: "command",
        policyId: "pci-cmd-redact",
        fabricId: "pci-compliance",
      },
    ]);

    const getStatusPlan = plans.find((p) => p.kind === "route" && p.name === "GET /payments/status");
    expect(getStatusPlan?.aspectProvenance?.map((p) => p.name)).toEqual([
      "rateLimitAspect",
      "pciRedactionAspect",
      "readCacheAspect",
    ]);

    // Non-PCI catalog module imported `legacy/raw-http` legally and received zero PCI fabric aspects
    const catalogPlan = plans.find((p) => p.kind === "route" && p.name === "GET /catalog/items");
    expect(catalogPlan?.aspectProvenance).toBeUndefined();

    // Inspection & LSP preview render fabric provenance cleanly
    const report = inspectApplicationAspects(compiled.graph, {
      aspectPolicies: cfg.aspectPolicies,
    });
    expect(formatAspectInspectionText(report)).toContain("policy/fabrics:pci-compliance(pci-route-ratelimit)");
    expect(renderExpandedStaticPipeline(compiled.graph, "ChargePaymentCommand")).toContain(
      "pciRedactionAspect (policy/fabrics:pci-compliance(pci-cmd-redact))",
    );

    // Closed delivery wire contracts pass without schema leakage
    const devCtx = createApplicationDevelopmentContext(compiled.graph);
    expect(() => parseApplicationDevelopmentContext(devCtx)).not.toThrow();
    expect(() => serializedExecutionSnapshot(compiled.graph)).not.toThrow();

    // Execute generated/application.ts to verify topological execution order at runtime
    const generatedApp = await import(pathToFileURL(join(root, "generated/application.ts")).href) as {
      createCompiledModules: () => Array<{
        name: string;
        controllers: Array<{
          routes: Array<{
            path: string;
            aspectPipeline?: (ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
          }>;
        }>;
      }>;
    };
    const aspectsMod = await import(pathToFileURL(join(root, "src/aspects/metalama.ts")).href) as { callLog: string[] };
    const paymentsCompiled = generatedApp.createCompiledModules().find((m) => m.name === "payments");
    const chargeRoute = paymentsCompiled?.controllers[0]?.routes.find((r) => r.path === "/");
    aspectsMod.callLog.length = 0;
    await chargeRoute!.aspectPipeline!({ kind: "route", name: "POST /payments", input: {} }, async () => {
      aspectsMod.callLog.push("handler:POST /payments");
      return { ok: true };
    });
    expect(aspectsMod.callLog).toEqual([
      "otel:POST /payments",
      "ratelimit:POST /payments",
      "pci-redact:POST /payments",
      "handler:POST /payments",
    ]);

    // Verify fabric.verify triggers SC4201 when a tier:pci module imports legacy/raw-http
    const badRoot = await makeTempDir("metalama-fabric-verify-fail-");
    await writeMetalamaFixture(badRoot, { illegalPciImport: true });
    const badCompiled = await compileProject(compileOptionsFromConfig(supacloudCfg, badRoot));
    const sc4201 = badCompiled.diagnostics.find((d) => d.errorCode === "SC4201");
    expect(sc4201?.message).toContain("fabric:pci-compliance:forbid-import:0");
  });

  test("detects topological aspect ordering cycles with SC4034 and target eligibility violations with SC4035", async () => {
    const root = await makeTempDir("metalama-cycle-and-elig-");
    await writeMetalamaFixture(root);

    // 1. Cycle in aspect ordering -> SC4034 blocking compilation
    const cycleCfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "starter",
        root: "src",
        outDir: "generated-cycle",
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts", "legacy/raw-http.ts"] },
        aspectRules: {
          rateLimitAspect: { before: ["pciRedactionAspect"] },
          pciRedactionAspect: { before: ["otelOuterAspect"] },
          otelOuterAspect: { before: ["rateLimitAspect"] },
        },
        architectureRules: [],
      }),
      root,
    );
    const cycleRes = await compileProject({ ...cycleCfg, writeOnError: true });
    expect(cycleRes.written).toEqual([]);
    const sc4034 = cycleRes.diagnostics.find((d) => d.errorCode === "SC4034");
    expect(sc4034).toBeDefined();
    expect(sc4034?.code).toBe("aspect-order-cycle");

    // 2. Eligibility violations:
    //    - externalRetryAspect with forbidInsideTransaction: true woven onto transactional ChargePaymentCommand
    //    - readCacheAspect with httpMethods: ["GET", "HEAD"] woven onto POST /payments
    //    - pciRedactionAspect with requireAuth: true woven onto auth: "public" GET /payments/public-ping
    const ineligibleCfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "starter",
        root: "src",
        outDir: "generated-ineligible",
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts", "legacy/raw-http.ts"] },
        aspectRules: {
          externalRetryAspect: {
            eligibility: { forbidInsideTransaction: true },
          },
          readCacheAspect: {
            eligibility: { httpMethods: ["GET", "HEAD"], readOnlyOnly: true },
          },
          pciRedactionAspect: {
            eligibility: { requireAuth: true },
          },
        },
        fabrics: [
          {
            id: "bad-weave",
            match: { modules: ["payments"] },
            weave: [
              {
                target: "command",
                aspect: { name: "externalRetryAspect", from: "./src/aspects/metalama.ts" },
              },
              {
                target: "route",
                operations: ["POST /payments"],
                aspect: { name: "readCacheAspect", from: "./src/aspects/metalama.ts" },
              },
              {
                target: "route",
                operations: ["GET /payments/public-ping"],
                aspect: { name: "pciRedactionAspect", from: "./src/aspects/metalama.ts" },
              },
            ],
          },
        ],
        architectureRules: [],
      }),
      root,
    );

    const ineligibleRes = await compileProject({ ...ineligibleCfg, writeOnError: true });
    expect(ineligibleRes.written).toEqual([]);
    const sc4035 = ineligibleRes.diagnostics.filter((d) => d.errorCode === "SC4035");
    expect(sc4035).toHaveLength(3);
    expect(sc4035.map((d) => d.message).join("\n")).toContain("forbidInsideTransaction");
    expect(sc4035.map((d) => d.message).join("\n")).toContain("httpMethods");
    expect(sc4035.map((d) => d.message).join("\n")).toContain("requireAuth");

    // 3. Incremental cache invalidates when aspectRules or fabrics change
    const inc = createIncrementalCompiler();
    try {
      const base = compileOptionsFromConfig(
        defineSupacloudConfig({
          governance: "starter",
          root: "src",
          outDir: "generated-inc",
          generateClient: false,
          generateOpenApi: false,
          generatePermissions: false,
          typeSafety: { exclude: ["runtime.ts", "legacy/raw-http.ts"] },
          fabrics: [
            {
              id: "f1",
              match: { modules: ["payments"] },
              weave: [
                { target: "route", aspect: { name: "rateLimitAspect", from: "./src/aspects/metalama.ts" } },
              ],
            },
          ],
          architectureRules: [
            {
              id: "no-unowned-src-files",
              kind: "forbid-unowned-src-files",
              allowPaths: ["app.module.ts", "runtime.ts", "aspects/", "legacy/"],
              severity: "error",
            },
          ],
        }),
        root,
      );
      const run1 = await inc.compile(base);
      expect(run1.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const run2 = await inc.compile(base, []);
      expect(run2.stats.cacheHit).toBe(true);

      const mutated = compileOptionsFromConfig(
        defineSupacloudConfig({
          governance: "starter",
          root: "src",
          outDir: "generated-inc",
          generateClient: false,
          generateOpenApi: false,
          generatePermissions: false,
          typeSafety: { exclude: ["runtime.ts", "legacy/raw-http.ts"] },
          aspectRules: {
            otelOuterAspect: { before: ["rateLimitAspect"] },
          },
          fabrics: [
            {
              id: "f1",
              match: { modules: ["payments"] },
              weave: [
                { target: "route", aspect: { name: "rateLimitAspect", from: "./src/aspects/metalama.ts" } },
              ],
            },
          ],
          architectureRules: [
            {
              id: "no-unowned-src-files",
              kind: "forbid-unowned-src-files",
              allowPaths: ["app.module.ts", "runtime.ts", "aspects/", "legacy/"],
              severity: "error",
            },
          ],
        }),
        root,
      );
      const run3 = await inc.compile(mutated, []);
      expect(run3.stats.cacheHit).toBe(false);
    } finally {
      await inc.reset();
    }
  });

  test("rejects malformed fabrics and aspectRules configurations fail-closed", () => {
    const invalidConfigs: unknown[] = [
      { fabrics: "invalid" },
      { fabrics: [{ id: "empty-fabric" }] },
      {
        fabrics: [
          { id: "dup", verify: { forbidControllerWriteSql: true } },
          { id: "dup", verify: { forbidUnguardedMutationRoute: true } },
        ],
      },
      {
        aspectPolicies: [{ id: "shared-id", target: "route", aspect: { name: "a", from: "pkg" } }],
        fabrics: [{ id: "f1", weave: [{ id: "shared-id", target: "route", aspect: { name: "b", from: "pkg" } }] }],
      },
      { aspectRules: { myAspect: { before: [] } } },
      { aspectRules: { myAspect: { eligibility: { httpMethods: ["INVALID"] } } } },
      { aspectRules: { myAspect: { eligibility: { forbidInsideTransaction: "yes" } } } },
    ];
    for (const candidate of invalidConfigs) {
      expect(() => defineSupacloudConfig(candidate as SupaCloudConfig)).toThrow();
    }
  });
});

describe("sqlx-style zero-eval static TypeScript SQL query codegen & ZModelIR compiler integration", () => {
  test("maps PostgreSQL typeOids and paramTypes to zero-eval static TypeScript contracts and monomorphic row guards", async () => {
    expect(pgTypeOidToTsType(2950, false)).toBe("string");
    expect(pgTypeOidToTsType(23, true)).toBe("number | null");
    expect(pgTypeOidToTsType(20, false)).toBe("string");
    expect(pgTypeOidToTsType(16, false)).toBe("boolean");
    expect(pgTypeOidToTsType(1009, false)).toBe("Array<string | null>");
    expect(pgParamTypeToTsType("uuid")).toBe("string | null");
    expect(pgParamTypeToTsType("int4[]")).toBe("ReadonlyArray<number | null> | null");
    expect(pgParamTypeToTsType("timestamptz")).toBe("string | Date | null");

    const queries = extractStaticSqlQueriesFromSource([
      {
        file: "src/orders/orders.query.ts",
        content: `
          const rows = await sql\`SELECT id, total_cents, paid, tags FROM public.orders WHERE tenant_id = \${tenantId} AND limit_n = \${limit}\`;
        `,
      },
    ]);
    expect(queries).toHaveLength(1);

    const verified = await verifySqlQueriesAgainstPostgres({
      queries,
      executor: {
        async prepare() {
          return {
            ok: true,
            paramTypes: ["uuid", "int4"],
            columns: [
              { name: "id", typeOid: 2950, nullable: false },
              { name: "total_cents", typeOid: 20, nullable: false },
              { name: "paid", typeOid: 16, nullable: false },
              { name: "tags", typeOid: 1009, nullable: true },
            ],
          };
        },
      },
    });
    expect(verified.ok).toBe(true);

    const tsModule = renderTypedSqlQueriesModule({
      cache: verified.cache,
      queries,
    });
    expect(tsModule).not.toMatch(/\bany\b/);
    expect(tsModule).not.toMatch(/\beval\s*\(/);
    expect(tsModule).not.toContain("new Function");
    expect(tsModule).toContain('"src/orders/orders.query.ts#1"');
    expect(tsModule).toContain('readonly params: readonly [p1: string | null, p2: number | null];');
    expect(tsModule).toContain(
      'readonly row: { readonly "id": string; readonly "total_cents": string; readonly "paid": boolean; readonly "tags": Array<string | null> | null };',
    );

    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const jsCode = transpiler.transformSync(tsModule);
    const mod = await import(`data:text/javascript;base64,${Buffer.from(jsCode, "utf8").toString("base64")}`) as {
      SQL_PREPARE_QUERY_CONTRACTS: Record<string, { paramCount: number; isRow: (v: unknown) => boolean }>;
    };
    const contract = mod.SQL_PREPARE_QUERY_CONTRACTS["src/orders/orders.query.ts#1"]!;
    expect(contract.paramCount).toBe(2);
    expect(contract.isRow({ id: "u-1", total_cents: "9900", paid: true, tags: ["vip", null] })).toBe(true);
    expect(contract.isRow({ id: "u-1", total_cents: "9900", paid: true, tags: null })).toBe(true);
    expect(contract.isRow({ id: "u-1", total_cents: 9900, paid: true, tags: null })).toBe(false);
  });

  test("ZModelIR drives compiler splinter FK/index lint and LSP first-class directive completions", async () => {
    const zmodel = `
model Tenant {
  id String @id
  @@map("tenants")
}
model Invoice {
  id String @id
  tenantId String @map("tenant_id")
  tenant Tenant @relation(fields: [tenantId], references: [id])
  deletedAt DateTime? @map("deleted_at")
  @@softDelete(field: "deletedAt")
  @@map("invoices")
}
`;
    const diags = lintSplinterRules({ zmodelText: zmodel, file: "schema.zmodel" });
    expect(diags.some((d) => d.errorCode === "SC4234" && d.message.includes("tenant_id"))).toBe(true);

    const lsp = new SupaCloudLanguageServer({});
    try {
      const completionRes = await lsp.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "textDocument/completion",
        params: {
          textDocument: { uri: "file:///tmp/schema.zmodel" },
          position: { line: 0, character: 0 },
        },
      });
      const labels = ((completionRes?.result as { items: Array<{ label: string }> })?.items ?? []).map((i) => i.label);
      expect(labels).toContain("@@fsm(field: ..., transitions: [...])");
      expect(labels).toContain("@@softDelete(field: ...)");
      expect(labels).toContain("@@hybridSearch(fields: [...], dim: ...)");
    } finally {
      await lsp.dispose();
    }
  });
});
