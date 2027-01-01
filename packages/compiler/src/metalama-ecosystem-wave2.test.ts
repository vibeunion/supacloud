import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  Immutable,
  type ImmutableValue,
  createRequestMemoizeAspect,
  createRequestScopedMemoizer,
  requestMemoizeAspect,
} from "../../app/src/memoization";
import {
  READ_CACHE_STORE,
  createInMemoryReadCacheStore,
  createReadCacheAspect,
} from "../../app/src/aspects";
import { compileProject } from "./compile";
import { renderContractsModule } from "./contract-codegen";
import { applyDiagnosticFix } from "./fixes";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { clearRustAstEngineCache, disposeRustAstWorker } from "./rust-ast-engine";
import { scanProductionSource } from "./type-safety";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
  clearRustAstEngineCache();
  disposeRustAstWorker();
});

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

const TYPEBOX_STUB = `
export interface TSchema { readonly [key: string]: unknown; }
export const Type = {
  Object: (properties: Record<string, unknown>, opts?: Record<string, unknown>): TSchema => ({
    type: "object",
    properties,
    required: Object.entries(properties)
      .filter(([, v]) => !(typeof v === "object" && v !== null && (v as Record<string, unknown>)["~optional"] === true))
      .map(([k]) => k),
    additionalProperties: false,
    ...(opts ?? {}),
  }),
  Optional: (schema: Record<string, unknown>): TSchema => ({ ...schema, "~optional": true }),
  Array: (items: Record<string, unknown>, opts?: Record<string, unknown>): TSchema => ({ type: "array", items, ...(opts ?? {}) }),
  String: (opts?: Record<string, unknown>): TSchema => ({ type: "string", ...(opts ?? {}) }),
  Number: (opts?: Record<string, unknown>): TSchema => ({ type: "number", ...(opts ?? {}) }),
  Boolean: (opts?: Record<string, unknown>): TSchema => ({ type: "boolean", ...(opts ?? {}) }),
};
`;

async function scaffoldRealAppProject(prefix: string): Promise<{ dir: string; srcDir: string; outDir: string }> {
  const dir = await makeTempDir(prefix);
  const srcDir = join(dir, "src");
  const outDir = join(dir, "generated");
  const appPkgDir = resolve(import.meta.dir, "../../app");
  await mkdir(join(dir, "node_modules", "@supacloud"), { recursive: true });
  await symlink(appPkgDir, join(dir, "node_modules", "@supacloud", "app"));
  await mkdir(join(dir, "node_modules", "typebox"), { recursive: true });
  await mkdir(srcDir, { recursive: true });
  await writeFile(
    join(dir, "node_modules", "typebox", "package.json"),
    JSON.stringify({ name: "typebox", version: "1.0.0", exports: "./index.ts" }),
  );
  await writeFile(join(dir, "node_modules", "typebox", "index.ts"), TYPEBOX_STUB);
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        lib: ["ESNext", "DOM"],
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        experimentalDecorators: true,
        skipLibCheck: true,
      },
      include: ["src/**/*.ts", "generated/**/*.ts"],
    }),
  );
  return { dir, srcDir, outDir };
}

describe("Metalama Ecosystem & Roslyn IOperation Wave 2 — Full Non-Invasive Parity", () => {
  test("Feature 1 (SC4256): Oxc syntax-pattern ArchitectureRule & Fabric verify with where-constraints, replace_syntax_pattern QuickFix, Rust/JS parity & SC4230 ratchet", async () => {
    const { srcDir, outDir } = await scaffoldRealAppProject("sc-wave2-syntax-pattern-");
    const ordersPath = join(srcDir, "orders.module.ts");
    await writeFile(
      ordersPath,
      `
import { Controller, defineModuleFabric, Get, Module } from "@supacloud/app";

function parseJsonSafe(inputText: string): Record<string, string> {
  return JSON.parse(inputText) as Record<string, string>;
}

@Controller({ path: "/orders" })
export class OrdersController {
  @Get("/legacy", { auth: "public" })
  legacy() {
    const rawPayload = '{"ok":"1"}';
    const allowedConfig = '{"ok":"2"}';
    const a = JSON.parse(rawPayload);
    const b = JSON.parse(allowedConfig);
    return { a, b, fn: typeof parseJsonSafe };
  }
}

@Module({
  name: "orders",
  controllers: [OrdersController],
  fabric: defineModuleFabric({
    verify: {
      syntaxPatterns: [
        {
          id: "ban-raw-json-parse",
          pattern: "JSON.parse($(arg))",
          where: { arg: "^raw" },
          message: "Use parseJsonSafe($(arg)) instead of raw JSON.parse on untrusted input",
          replaceWith: "parseJsonSafe($(arg))",
        },
      ],
    },
  }),
})
export class OrdersModule {}
`,
    );

    const rustCompiled = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      detectOrphanModules: false,
    });
    const rustViolations = rustCompiled.diagnostics.filter((d) => d.errorCode === "SC4256");
    expect(rustViolations).toHaveLength(1);
    expect(rustViolations[0]?.message).toContain("Use parseJsonSafe(rawPayload)");
    expect(rustViolations[0]?.fix?.type).toBe("replace_syntax_pattern");

    // Verify JS fallback parity under SUPACLOUD_DISABLE_RUST_AST=1
    process.env["SUPACLOUD_DISABLE_RUST_AST"] = "1";
    clearRustAstEngineCache();
    const jsCompiled = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      detectOrphanModules: false,
    });
    const jsViolations = jsCompiled.diagnostics.filter((d) => d.errorCode === "SC4256");
    expect(jsViolations).toHaveLength(1);
    expect(jsViolations[0]?.line).toBe(rustViolations[0]?.line);
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    clearRustAstEngineCache();

    // Apply replace_syntax_pattern QuickFix and confirm clean recompile
    const fixResult = await applyDiagnosticFix(rustViolations[0]!.fix!, { rootDir: srcDir, dryRun: false });
    expect(fixResult.changed).toBe(true);
    const updatedSource = await readFile(ordersPath, "utf8");
    expect(updatedSource).toContain("const a = parseJsonSafe(rawPayload);");
    expect(updatedSource).toContain("const b = JSON.parse(allowedConfig);");

    const fixedCompiled = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      detectOrphanModules: false,
    });
    expect(fixedCompiled.diagnostics.filter((d) => d.errorCode === "SC4256")).toEqual([]);

    // Verify SC4230 Governance Ratchet catches removing or narrowing syntax-pattern rules
    const ratchet = checkGovernanceRatchet({
      baseConfigSource: `
        export default {
          architectureRules: [
            { id: "no-console-log", kind: "syntax-pattern", pattern: "console.log($(msg))", message: "ban console.log" },
          ],
          fabrics: [
            {
              id: "core-fabric",
              verify: {
                syntaxPatterns: [{ id: "no-date-now", pattern: "Date.now()", message: "use ClockPort" }],
              },
            },
          ],
        };
      `,
      currentConfigSource: `
        export default {
          architectureRules: [],
          fabrics: [
            {
              id: "core-fabric",
              verify: {},
            },
          ],
        };
      `,
    });
    expect(ratchet.ok).toBe(false);
    expect(ratchet.diagnostics.filter((d) => d.errorCode === "SC4230").length).toBeGreaterThanOrEqual(2);
  });

  test("Feature 2 (SC6016): @Immutable() & ImmutableValue deep boundary immutability analyzer blocks in-place mutations while permitting constructor init & pure copies", async () => {
    @Immutable()
    class RuntimeCheckDto implements ImmutableValue {
      declare readonly __supacloudImmutableBrand?: true;
      readonly amount: number;
      constructor(amount: number) {
        this.amount = amount;
      }
    }
    expect(new RuntimeCheckDto(42).amount).toBe(42);

    const { dir, srcDir } = await scaffoldRealAppProject("sc-wave2-immutability-");
    await writeFile(
      join(srcDir, "immutable-orders.ts"),
      `
import { Body, Command, Controller, Immutable, type ImmutableValue, Injectable, Post } from "@supacloud/app";

@Immutable()
export class MoneyValue implements ImmutableValue {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }

  mutateIllegally(): void {
    (this as { cents: number }).cents = 99;
  }
}

export interface OrderInputDto {
  qty: number;
  tags: string[];
  note?: string;
  price: MoneyValue;
}

@Injectable()
@Command({
  name: "orders.place",
  permission: "orders:place",
  transaction: "none",
  idempotency: "none",
})
export class PlaceOrderCommand {
  async execute(input: OrderInputDto): Promise<OrderInputDto> {
    input.qty += 1;
    input.tags.push("mutated");
    delete input.note;
    Object.assign(input, { qty: 10 });
    const safeClone: OrderInputDto = { ...input, tags: [...input.tags, "ok"] };
    return safeClone;
  }
}

@Controller({ path: "/orders" })
export class OrdersController {
  @Post("/", { auth: "public" })
  create(@Body() body: OrderInputDto): OrderInputDto {
    body.tags.sort();
    return { ...body };
  }
}
`,
    );

    const diags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    const sc6016 = diags.filter((d) => d.errorCode === "SC6016");
    expect(sc6016.length).toBe(6);
    expect(sc6016.some((d) => d.message.includes("this"))).toBe(true);
    expect(sc6016.some((d) => d.message.includes(".push("))).toBe(true);
    expect(sc6016.some((d) => d.message.includes(".sort("))).toBe(true);
    expect(sc6016.some((d) => d.message.includes("Object.assign"))).toBe(true);
  });

  test("Feature 3 (SC4055 & compiledCacheKey): hoists monomorphic AOT CacheKey projector honoring [NotCacheKey] (x-cache-key: false) and blocks schema typos, credentials & public @pii leaks", async () => {
    const { dir, srcDir, outDir } = await scaffoldRealAppProject("sc-wave2-cachekey-");
    await writeFile(
      join(dir, "schema.zmodel"),
      [
        'datasource db { provider = "postgresql" }',
        "model Customer {",
        "  id String @id",
        "  ssn String @pii",
        "}",
      ].join("\n"),
    );

    await writeFile(
      join(srcDir, "schemas.ts"),
      `
import { Type } from "typebox";
export const OrderParams = Type.Object({
  orderId: Type.String(),
});
export const OrderQuery = Type.Object({
  page: Type.Optional(Type.Number()),
  filter: Type.Optional(Type.String()),
  requestTraceId: Type.Optional(Type.String({ "x-cache-key": false })),
});
export const OrderResponse = Type.Object({
  ok: Type.Boolean(),
});
`,
    );

    await writeFile(
      join(srcDir, "orders.module.ts"),
      `
import { Controller, Get, Module, Param, Query, READ_CACHE_STORE, readCacheAspect } from "@supacloud/app";
import { createInMemoryReadCacheStore } from "@supacloud/app/aspects";
import { OrderParams, OrderQuery, OrderResponse } from "./schemas";

export function makeOrdersCacheStore() {
  return createInMemoryReadCacheStore();
}

@Controller({ path: "/orders" })
export class OrdersController {
  @Get("/:orderId", {
    permission: "orders:read",
    params: OrderParams,
    query: OrderQuery,
    responses: { 200: OrderResponse },
    aspects: [readCacheAspect({ ttlSeconds: 30, varyBy: "tenant" })],
  })
  getOrder(@Param("orderId") _id: string, @Query() _q: unknown) {
    return { ok: true };
  }
}

@Module({
  name: "orders",
  controllers: [OrdersController],
  providers: [{ provide: READ_CACHE_STORE, useFactory: makeOrdersCacheStore }],
})
export class OrdersModule {}
`,
    );

    const validCompiled = await compileProject({
      rootDir: srcDir,
      outDir,
      detectOrphanModules: false,
    });
    expect(validCompiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const generatedAppCode = await readFile(join(outDir, "application.ts"), "utf8");
    expect(generatedAppCode).toContain("compiledCacheKey: __cacheKey_Orders_1");
    const cacheKeySection = generatedAppCode.slice(generatedAppCode.indexOf("const __cacheKey_Orders_1 ="));
    expect(cacheKeySection).not.toContain("requestTraceId");
    expect(cacheKeySection).not.toContain("Object.keys");

    // Execute generated application module's compiled aspectPipeline & compiledCacheKey end-to-end!
    const generatedMod = (await import(pathToFileURL(join(outDir, "application.ts")).href)) as {
      createCompiledModules: () => ReadonlyArray<{
        createServices: (deps: Record<string, unknown>, imported: Record<string, Record<string, unknown>>) => Record<string, unknown>;
        controllers: ReadonlyArray<{
          routes: ReadonlyArray<{
            aspectPipeline?: (
              ctx: Record<string, unknown>,
              next: () => Promise<unknown>,
            ) => Promise<unknown>;
          }>;
        }>;
      }>;
    };
    const [ordersMod] = generatedMod.createCompiledModules();
    const services = ordersMod!.createServices({}, {});
    const routePipeline = ordersMod!.controllers[0]!.routes[0]!.aspectPipeline;
    expect(typeof routePipeline).toBe("function");
    expect(typeof createReadCacheAspect).toBe("function");
    expect(READ_CACHE_STORE.name).toBe("supacloud.read-cache-store");

    let executions = 0;
    const invokeWith = async (requestTraceId: string) =>
      await routePipeline!(
        {
          kind: "route",
          name: "GET /orders/:orderId",
          input: {
            params: { orderId: "ord_1" },
            query: { filter: "paid", page: 1, requestTraceId },
            body: undefined,
          },
          requestContext: { principalId: "u_1", tenantId: "t_1" },
          services,
        },
        async () => {
          executions += 1;
          return { count: executions };
        },
      );

    const first = await invokeWith("trace-aaa");
    const second = await invokeWith("trace-bbb");
    expect(first).toEqual({ count: 1 });
    expect(second).toEqual({ count: 1 });
    expect(executions).toBe(1);

    // 2. Negative SC4055 checks: unknown schema field, credential token field, [NotCacheKey] field in includeKeyFields, and @pii field on public shared cache
    await writeFile(
      join(srcDir, "bad-schemas.ts"),
      `
import { Type } from "typebox";
export const BadQuery = Type.Object({
  ssn: Type.Optional(Type.String()),
  apiSecret: Type.Optional(Type.String()),
  traceId: Type.Optional(Type.String({ "x-cache-key": false })),
});
`,
    );
    await writeFile(
      join(srcDir, "orders.module.ts"),
      `
import { Controller, Get, Module, Query, READ_CACHE_STORE, readCacheAspect } from "@supacloud/app";
import { createInMemoryReadCacheStore } from "@supacloud/app/aspects";
import { OrderResponse } from "./schemas";
import { BadQuery } from "./bad-schemas";

export function makeOrdersCacheStore() {
  return createInMemoryReadCacheStore();
}

@Controller({ path: "/orders" })
export class OrdersController {
  @Get("/bad", {
    auth: "public",
    query: BadQuery,
    responses: { 200: OrderResponse },
    aspects: [
      readCacheAspect({
        ttlSeconds: 30,
        varyBy: "public",
        includeKeyFields: ["query.doesNotExist", "query.apiSecret", "query.traceId", "query.ssn"],
      }),
    ],
  })
  bad(@Query() _q: unknown) {
    return { ok: true };
  }
}

@Module({
  name: "orders",
  controllers: [OrdersController],
  providers: [{ provide: READ_CACHE_STORE, useFactory: makeOrdersCacheStore }],
})
export class OrdersModule {}
`,
    );

    const badCompiled = await compileProject({
      rootDir: srcDir,
      outDir,
      zmodel: join(dir, "schema.zmodel"),
      detectOrphanModules: false,
    });
    const sc4055 = badCompiled.diagnostics.filter((d) => d.errorCode === "SC4055");
    expect(sc4055.length).toBe(4);
  });

  test("Feature 4 (Metalama.Patterns.Contracts 2026.1): schema-bound [Invariant], conditional when, luhn ([CreditCard]), isoDateTime, and OpenAPI 3.1 / WebMCP projection", async () => {
    const standalone = renderContractsModule([
      {
        name: "payment",
        fields: [
          { path: "paymentMethod", oneOf: ["card", "invoice"] },
          {
            path: "cardNumber",
            required: true,
            luhn: true,
            when: { field: "paymentMethod", equals: "card" },
          },
          { path: "settledAt", isoDateTime: true },
        ],
      },
    ]);
    expect(standalone.diagnostics).toEqual([]);
    const validatorMod = (await import(
      `data:text/typescript;base64,${Buffer.from(standalone.code, "utf8").toString("base64")}`
    )) as {
      validatePaymentContract: (v: unknown) => Array<{ path: string; message: string }>;
    };

    expect(
      validatorMod.validatePaymentContract({
        paymentMethod: "invoice",
        settledAt: "2026-12-31T23:59:59Z",
      }),
    ).toEqual([]);

    const badCardViolations = validatorMod.validatePaymentContract({
      paymentMethod: "card",
      cardNumber: "4111111111111112",
      settledAt: "not-a-timestamp",
    });
    expect(badCardViolations.map((v) => v.path)).toEqual(["cardNumber", "settledAt"]);

    expect(
      validatorMod.validatePaymentContract({
        paymentMethod: "card",
        cardNumber: "4111 1111 1111 1111",
        settledAt: "2026-12-31T18:30:00+09:00",
      }),
    ).toEqual([]);

    // End-to-end schema-bound [Invariant] auto-expansion across Route + @Command + OpenAPI 3.1 + WebMCP
    const { srcDir, outDir } = await scaffoldRealAppProject("sc-wave2-invariants-");
    await writeFile(
      join(srcDir, "schemas.ts"),
      `
import { Type } from "typebox";
export const ChargeCardPayload = Type.Object({
  method: Type.String(),
  cardNumber: Type.Optional(Type.String()),
  occurredAt: Type.String(),
  amountCents: Type.Number(),
});
export const ChargeCardResult = Type.Object({
  receiptId: Type.String(),
});
`,
    );
    await writeFile(
      join(srcDir, "payments.module.ts"),
      `
import { Body, Command, Controller, Injectable, Module, Post } from "@supacloud/app";
import { ChargeCardPayload, ChargeCardResult } from "./schemas";

@Injectable()
@Command({
  name: "payments.charge",
  permission: "payments:charge",
  transaction: "required",
  idempotency: "required",
  audit: "payments.charged",
  input: ChargeCardPayload,
  output: ChargeCardResult,
})
export class ChargeCardCommand {
  async execute(_input: unknown) {
    return { receiptId: "rcpt_01" };
  }
}

@Controller({ path: "/payments" })
export class PaymentsController {
  @Post("/charge", {
    command: ChargeCardCommand,
    body: ChargeCardPayload,
    responses: { 200: ChargeCardResult },
  })
  async charge(@Body() body: unknown) {
    return body;
  }
}

@Module({ name: "payments", controllers: [PaymentsController], providers: [ChargeCardCommand] })
export class PaymentsModule {}
`,
    );

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      detectOrphanModules: false,
      commandCapabilities: {
        requirePersistentAdapters: false,
        permission: true,
        audit: true,
        idempotency: true,
        transaction: true,
      },
      contracts: [
        {
          name: "ChargeCardSchemaInvariant",
          target: { schema: "ChargeCardPayload" },
          fields: [
            { path: "amountCents", integer: true, min: 100 },
            { path: "occurredAt", isoDateTime: true },
            { path: "cardNumber", required: true, luhn: true, when: { field: "method", equals: "card" } },
          ],
        },
      ],
      generateOpenApi: true,
      openApi: { title: "Payments Invariant API", version: "1.0.0" },
      generateWebMcp: true,
      webMcp: { expose: "all-governed" },
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const contractsCode = await readFile(join(outDir, "contracts.ts"), "utf8");
    expect(contractsCode).toContain("ChargeCardSchemaInvariant");

    const openApiMod = (await import(pathToFileURL(join(outDir, "openapi.ts")).href)) as {
      createOpenApiDocument: () => { paths: Record<string, Record<string, Record<string, unknown>>> };
    };
    const doc = openApiMod.createOpenApiDocument();
    const postOp = doc.paths["/payments/charge"]?.["post"] as Record<string, unknown>;
    const reqBody = postOp["requestBody"] as { content: { "application/json": { schema: Record<string, unknown> } } };
    const allOf = reqBody.content["application/json"].schema["allOf"] as Array<Record<string, unknown>>;
    const overlayProps = allOf[1]?.["properties"] as Record<string, Record<string, unknown>>;
    expect(overlayProps["amountCents"]).toEqual({ type: "integer", minimum: 100 });
    expect(overlayProps["occurredAt"]).toEqual({ format: "date-time" });
    expect((allOf[1]?.["required"] as string[] | undefined) ?? []).not.toContain("cardNumber");

    const webMcpMod = (await import(pathToFileURL(join(outDir, "webmcp.ts")).href)) as {
      WEBMCP_TOOL_CATALOG: ReadonlyArray<{
        name: string;
        inputSchema: { properties: Record<string, Record<string, unknown>>; required?: readonly string[] };
      }>;
    };
    const chargeTool = webMcpMod.WEBMCP_TOOL_CATALOG.find((t) => t.name === "payments_charge");
    expect(chargeTool?.inputSchema.properties["amountCents"]).toMatchObject({ type: "integer", minimum: 100 });
    expect(chargeTool?.inputSchema.properties["occurredAt"]).toMatchObject({ format: "date-time" });
  });

  test("Feature 5 (Metalama.Patterns.Memoization): requestMemoizeAspect & createRequestScopedMemoizer coalesce per-request reads, evict rejections, and reject POST/transactional targets (SC4035)", async () => {
    const req1 = { id: "req_1" };
    const req2 = { id: "req_2" };
    let dbReads = 0;
    const loadTenantFeatures = createRequestScopedMemoizer(
      async (_req: { id: string }, tenantId: string) => {
        const seq = ++dbReads;
        await Bun.sleep(5);
        return { tenantId, seq };
      },
    );

    const [a1, a2, b1] = await Promise.all([
      loadTenantFeatures(req1, "t_alpha"),
      loadTenantFeatures(req1, "t_alpha"),
      loadTenantFeatures(req2, "t_alpha"),
    ]);
    expect(a1).toBe(a2);
    expect(b1.seq).not.toBe(a1.seq);
    expect(dbReads).toBe(2);

    const memoAspect = createRequestMemoizeAspect();
    const reqCtxToken = { requestId: "r_100" };
    let routeHits = 0;
    let shouldFail = true;
    await expect(
      memoAspect(
        {
          kind: "route",
          name: "GET /catalog",
          input: { query: { lang: "zh-CN" } },
          requestContext: reqCtxToken,
        },
        async () => {
          routeHits += 1;
          if (shouldFail) throw new Error("transient upstream failure");
          return { items: ["a"] };
        },
      ),
    ).rejects.toThrow("transient upstream failure");

    shouldFail = false;
    const [r1, r2] = await Promise.all([
      memoAspect(
        { kind: "route", name: "GET /catalog", input: { query: { lang: "zh-CN" } }, requestContext: reqCtxToken },
        async () => {
          routeHits += 1;
          return { items: ["a"], hit: routeHits };
        },
      ),
      memoAspect(
        { kind: "route", name: "GET /catalog", input: { query: { lang: "zh-CN" } }, requestContext: reqCtxToken },
        async () => {
          routeHits += 1;
          return { items: ["a"], hit: routeHits };
        },
      ),
    ]);
    expect(r1).toEqual({ items: ["a"], hit: 2 });
    expect(r2).toBe(r1);
    expect(routeHits).toBe(2);
    expect(typeof requestMemoizeAspect).toBe("function");

    const { srcDir, outDir } = await scaffoldRealAppProject("sc-wave2-memo-");
    await writeFile(
      join(srcDir, "catalog.module.ts"),
      `
import { Controller, Get, Module, Post, requestMemoizeAspect } from "@supacloud/app";

@Controller({ path: "/catalog" })
export class CatalogController {
  @Get("/", { auth: "public", aspects: [requestMemoizeAspect()] })
  list() { return []; }

  @Post("/", { auth: "public", aspects: [requestMemoizeAspect()] })
  mutate() { return { ok: true }; }
}

@Module({ name: "catalog", controllers: [CatalogController] })
export class CatalogModule {}
`,
    );

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      detectOrphanModules: false,
    });
    const sc4035 = compiled.diagnostics.filter((d) => d.errorCode === "SC4035");
    expect(sc4035).toHaveLength(1);
    expect(sc4035[0]?.message).toContain("POST");
  });

  test("Feature 6 (SC6017 CA2016 & SC6018 CA2000): detects unforwarded AbortSignal & unmanaged Disposable/AsyncDisposable and repairs both via QuickFixes", async () => {
    const { dir, srcDir } = await scaffoldRealAppProject("sc-wave2-roslyn-flow-");
    const svcFile = join(srcDir, "upstream.service.ts");
    await writeFile(
      svcFile,
      `
export interface ScopedSpan {
  readonly spanId: string;
  [Symbol.dispose](): void;
}

export interface AsyncLease {
  readonly leaseId: string;
  [Symbol.asyncDispose](): Promise<void>;
}

export function startSpan(name: string): ScopedSpan {
  return { spanId: name, [Symbol.dispose]() {} };
}

export function acquireLease(key: string): AsyncLease {
  return { leaseId: key, async [Symbol.asyncDispose]() {} };
}

async function queryBackend(endpoint: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<number> {
  return endpoint.length + (options?.timeoutMs ?? 0);
}

export async function loadOrderDetails(ctx: { readonly signal: AbortSignal }, endpoint: string): Promise<number> {
  const leakedSpan = startSpan("orders.load");
  const leakedLease = acquireLease("orders.lock");
  const res = await fetch(endpoint);
  const count = await queryBackend(endpoint, { timeoutMs: 500 });
  return res.status + count + leakedSpan.spanId.length + leakedLease.leaseId.length;
}

export function createManagedSpan(): ScopedSpan {
  const returnedSpan = startSpan("escaped.ok");
  return returnedSpan;
}
`,
    );

    const initialDiags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    const sc6017 = initialDiags.filter((d) => d.errorCode === "SC6017");
    const sc6018 = initialDiags.filter((d) => d.errorCode === "SC6018");
    expect(sc6017).toHaveLength(2);
    expect(sc6018).toHaveLength(2);
    expect(sc6018.some((d) => d.message.includes("leakedSpan") && d.message.includes('"using"'))).toBe(true);
    expect(sc6018.some((d) => d.message.includes("leakedLease") && d.message.includes('"await using"'))).toBe(true);

    for (const d of [...sc6018, ...sc6017]) {
      expect(d.fix).toBeDefined();
      const applied = await applyDiagnosticFix(d.fix!, { rootDir: dir, dryRun: false });
      expect(applied.changed).toBe(true);
    }

    const fixedText = await readFile(svcFile, "utf8");
    expect(fixedText).toContain('using leakedSpan = startSpan("orders.load");');
    expect(fixedText).toContain('await using leakedLease = acquireLease("orders.lock");');
    expect(fixedText).toContain("await fetch(endpoint, { signal: ctx.signal });");
    expect(fixedText).toContain("await queryBackend(endpoint, { timeoutMs: 500, signal: ctx.signal });");

    const afterDiags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    expect(afterDiags.filter((d) => d.errorCode === "SC6017" || d.errorCode === "SC6018")).toEqual([]);
  });
});
