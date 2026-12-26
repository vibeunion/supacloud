import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Value } from "typebox/value";
import * as ts from "@supacloud/db/typescript";
import { checkProject, compileProject } from "./compile";
import { buildDeliveryProject } from "./delivery-build";
import { renderDeliveryHttpEntry } from "./delivery-http";
import { APPLICATION_RUNTIME_PROBE_PATH } from "./delivery-readiness";
import { bundleEdgeFunctionArtifact, verifyZeroEvalEdgeBundle } from "./edge-bundle";
import { FIXTURE_TSCONFIG, RUNTIME_SOURCE } from "./fixtures/runtime-source";
import { createDependencyGraphCache } from "./incremental";
import {
  compileStaticHttpParamsDecoder,
  compileStaticHttpQueryDecoder,
  HTTP_COERCE_META_KEY,
} from "./http-decoder-aot";
import {
  collectCompiledRouteValidators,
  extractStaticSchemaFromDeclaration,
  inspectAotCoverage,
} from "./route-schema-aot";
import { compileStandaloneBunBinary } from "./standalone-binary";
import { scanGeneratedArtifacts } from "./type-safety";

async function writeElysiaTypeboxStub(nmDir: string) {
  const pkgDir = join(nmDir, "elysia");
  await mkdir(pkgDir, { recursive: true });
  await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "elysia", type: "module", exports: "./index.js", types: "./index.d.ts" }));
  await writeFile(join(pkgDir, "index.js"), 'import { Type } from "typebox";\nexport const t = { ...Type, UnionEnum: (values) => Type.Union(values.map((v) => Type.Literal(v))) };\n');
  await writeFile(join(pkgDir, "index.d.ts"), 'import { Type, type TLiteral, type TUnion } from "typebox";\nexport const t: typeof Type & { UnionEnum<const T extends readonly (string | number)[]>(values: T): TUnion<{ [K in keyof T]: TLiteral<T[K] & (string | number)> }>; };\n');
}

async function extractNamedSchemasFromSource(
  files: Readonly<Record<string, string>>,
  entryFile: string,
  exportNames: readonly string[],
) {
  const dir = await mkdtemp(join(tmpdir(), "route-schema-ast-"));
  try {
    await mkdir(join(dir, "node_modules"), { recursive: true });
    for (const pkg of ["typebox", "@types", "bun-types"]) {
      const candidate = resolve(import.meta.dir, "../node_modules", pkg);
      if (existsSync(candidate)) {
        await symlink(candidate, join(dir, "node_modules", pkg));
      }
    }
    await writeElysiaTypeboxStub(join(dir, "node_modules"));
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      await mkdir(resolve(full, ".."), { recursive: true });
      await writeFile(full, content, "utf8");
    }
    const entryPath = join(dir, entryFile);
    await using program = await ts.createProgram(
      Object.keys(files).map((rel) => join(dir, rel)),
      {
        strict: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        skipLibCheck: true,
      },
    );
    const checker = program.getTypeChecker();
    const sf = program.getSourceFile(entryPath);
    if (!sf) throw new Error("Missing entry source file");

    const resolveIdentifier = async (id: ts.Identifier): Promise<ts.Declaration | undefined> => {
      let sym = id.parent && ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
        ? await checker.getShorthandAssignmentValueSymbol(id.parent)
        : await checker.getSymbolAtLocation(id);
      if (!sym) return undefined;
      let decls = await ts.declarationsOf(sym);
      for (let guard = 0; guard < 4; guard += 1) {
        const isAlias = decls.some(
          (d) => ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d),
        );
        if (!isAlias || !(sym.flags & ts.SymbolFlags.Alias)) break;
        sym = await checker.getAliasedSymbol(sym);
        decls = await ts.declarationsOf(sym);
      }
      return decls[0];
    };

    const results = new Map<string, Awaited<ReturnType<typeof extractStaticSchemaFromDeclaration>>>();
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && exportNames.includes(decl.name.text)) {
          results.set(
            decl.name.text,
            await extractStaticSchemaFromDeclaration(decl, resolveIdentifier),
          );
        }
      }
    }
    return results;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Hermetic AST route schema extraction & static TypeBox Code() AOT pipeline", () => {
  test("extracts Type.*, Elysia t.*, plain JSON Schema literals, cross-file consts & TS enums without executing source", async () => {
    const extracted = await extractNamedSchemasFromSource(
      {
        "shared.ts": [
          'import { t } from "elysia";',
          'throw new Error("SHARED_MODULE_MUST_NEVER_EXECUTE");',
          "export enum TicketPriority { Low = 1, High = 2 }",
          'export enum TicketState { Open = "open", Closed = "closed" }',
          'export const REGION_CODES = ["ap-northeast-1", "us-east-1"] as const;',
          'export const BaseAuditFields = t.Object({ tenantId: t.String({ format: "uuid" }) });',
        ].join("\n"),
        "contracts.ts": [
          'import { Type } from "typebox";',
          'import { t } from "elysia";',
          'import { BaseAuditFields, REGION_CODES, TicketPriority, TicketState } from "./shared";',
          'throw new Error("CONTRACTS_MODULE_MUST_NEVER_EXECUTE");',
          "",
          "const BaseTicket = Type.Object({",
          '  code: t.RegExp(/^[A-Z]{2}-\\d{3}$/),',
          "  priority: Type.Enum(TicketPriority),",
          "  state: t.Enum(TicketState),",
          "  region: t.UnionEnum(REGION_CODES),",
          "  note: t.Nullable(t.String({ maxLength: 40 })),",
          "  hint: t.MaybeEmpty(t.String({ minLength: 2 })),",
          "  coords: Type.Tuple([Type.Number(), Type.Integer({ minimum: 0 })]),",
          "  labels: Type.Record(Type.String({ minLength: 1 }), Type.Boolean()),",
          "});",
          "",
          "export const CreateTicketBody = t.Composite([",
          "  BaseAuditFields,",
          "  Type.Pick(BaseTicket, [\"code\", \"priority\", \"state\", \"region\", \"note\", \"hint\", \"coords\", \"labels\"]),",
          "  t.Object({",
          "    ...Type.Partial(Type.Omit(BaseTicket, [\"coords\", \"labels\"])).properties,",
          "    nonEmptyTag: t.Not(t.Literal(\"forbidden\")),",
          "  }),",
          "], { additionalProperties: false });",
          "",
          "export const OptionalFilterQuery = t.Optional(t.Object({ limit: t.Integer({ minimum: 1, maximum: 50 }) }));",
          "",
          "export const PlainJsonReceipt = {",
          '  type: "object",',
          "  properties: {",
          '    ok: { const: true },',
          '    ticketId: { type: "string", minLength: 3 },',
          "  },",
          '  required: ["ok", "ticketId"],',
          "  additionalProperties: false,",
          "} as const;",
          "",
          "export const SkippedOpaque = Type.Unknown();",
          "export const SkippedNumeric = t.Object({ page: t.Numeric({ minimum: 1 }) });",
          "export const SkippedTransform = Type.Codec(Type.String()).Decode((v) => v.trim()).Encode((v) => v);",
        ].join("\n"),
      },
      "contracts.ts",
      [
        "CreateTicketBody",
        "OptionalFilterQuery",
        "PlainJsonReceipt",
        "SkippedOpaque",
        "SkippedNumeric",
        "SkippedTransform",
      ],
    );

    const createBody = extracted.get("CreateTicketBody");
    expect(createBody?.kind).toBe("resolved");
    if (createBody?.kind !== "resolved") throw new Error("expected resolved CreateTicketBody");

    const validPayload = {
      tenantId: "550e8400-e29b-41d4-a716-446655440000",
      code: "SC-101",
      priority: 2,
      state: "open",
      region: "ap-northeast-1",
      note: null,
      coords: [35.68, 4],
      labels: { urgent: true },
      nonEmptyTag: "allowed",
    };
    expect(Value.Check(createBody.schema, validPayload)).toBe(true);
    expect(Value.Check(createBody.schema, { ...validPayload, code: "bad" })).toBe(false);
    expect(Value.Check(createBody.schema, { ...validPayload, priority: 99 })).toBe(false);
    expect(Value.Check(createBody.schema, { ...validPayload, region: "eu-west-1" })).toBe(false);
    expect(Value.Check(createBody.schema, { ...validPayload, nonEmptyTag: "forbidden" })).toBe(false);
    expect(Value.Check(createBody.schema, { ...validPayload, undeclared: 1 })).toBe(false);

    const optionalQuery = extracted.get("OptionalFilterQuery");
    expect(optionalQuery?.kind).toBe("resolved");
    if (optionalQuery?.kind === "resolved") {
      expect(Value.Check(optionalQuery.schema, undefined)).toBe(true);
      expect(Value.Check(optionalQuery.schema, { limit: 10 })).toBe(true);
      expect(Value.Check(optionalQuery.schema, { limit: 0 })).toBe(false);
    }

    const plainJson = extracted.get("PlainJsonReceipt");
    expect(plainJson?.kind).toBe("resolved");
    if (plainJson?.kind === "resolved") {
      expect(Value.Check(plainJson.schema, { ok: true, ticketId: "TCK-1" })).toBe(true);
      expect(Value.Check(plainJson.schema, { ok: false, ticketId: "TCK-1" })).toBe(false);
    }

    expect(extracted.get("SkippedOpaque")).toEqual({ kind: "skipped", reason: "opaque" });
    const numericQuery = extracted.get("SkippedNumeric");
    expect(numericQuery?.kind).toBe("resolved");
    if (numericQuery?.kind === "resolved") {
      const pageProp = (numericQuery.schema as { properties?: Record<string, Record<string, unknown>> }).properties?.["page"];
      expect(pageProp?.[HTTP_COERCE_META_KEY]).toBe("numeric");
    }
    expect(extracted.get("SkippedTransform")).toEqual({ kind: "skipped", reason: "codec-or-transform" });

    // Non-recursive $ref / $defs expands statically, while cyclic recursive $ref skips cleanly.
    const nonRecursiveRef = collectCompiledRouteValidators(
      {
        routeSchemas: {
          "src/ref:RefSchema": {
            type: "object",
            properties: { node: { $ref: "#/$defs/Node" } },
            required: ["node"],
            $defs: { Node: { type: "string", minLength: 2 } },
          },
        },
      },
      [{
        name: "ref-mod",
        className: "RefModule",
        file: "src/ref.module.ts",
        line: 1,
        imports: [],
        providers: [],
        commands: [],
        queries: [],
        exports: [],
        controllers: [{
          className: "RefController",
          path: "/ref",
          scope: "application",
          deps: [],
          file: "src/ref.controller.ts",
          importPath: "src/ref.controller",
          schemaImports: { RefSchema: "src/ref" },
          routes: [{ method: "POST", path: "/", handler: "check", body: "RefSchema", responses: { "200": "RefSchema" } }],
        }],
      }],
    );
    expect(nonRecursiveRef.validatorCount).toBe(1);
    expect(nonRecursiveRef.serializerCount).toBe(1);

    const cyclicRef = collectCompiledRouteValidators(
      {
        routeSchemas: {
          "src/ref:CyclicSchema": {
            $id: "Node",
            type: "object",
            properties: { next: { $ref: "#/$defs/Node" } },
            $defs: {
              Node: {
                type: "object",
                properties: { next: { $ref: "#/$defs/Node" } },
              },
            },
          },
        },
      },
      [{
        name: "cyclic-mod",
        className: "CyclicModule",
        file: "src/cyclic.module.ts",
        line: 1,
        imports: [],
        providers: [],
        commands: [],
        queries: [],
        exports: [],
        controllers: [{
          className: "CyclicController",
          path: "/cyclic",
          scope: "application",
          deps: [],
          file: "src/cyclic.controller.ts",
          importPath: "src/cyclic.controller",
          schemaImports: { CyclicSchema: "src/ref" },
          routes: [{ method: "POST", path: "/", handler: "check", body: "CyclicSchema" }],
        }],
      }],
    );
    expect(cyclicRef.validatorCount).toBe(0);
  });

  test("compileProject embeds inline validators, supports standalone validators.ts, incremental cache, ZModel schemas & requireStaticValidators", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-route-aot-e2e-"));
    try {
      await mkdir(join(project, "node_modules"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
      await writeElysiaTypeboxStub(join(project, "node_modules"));
      await mkdir(join(project, "src"), { recursive: true });

      await writeFile(join(project, "tsconfig.json"), FIXTURE_TSCONFIG, "utf8");
      await writeFile(
        join(project, "schema.zmodel"),
        [
          "enum OrderStatus {",
          "  PENDING",
          "  PAID",
          "}",
          "model OrderRecord {",
          "  id String @id",
          "  amount Int",
          "  status OrderStatus",
          "  memo String?",
          "}",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/runtime.ts"),
        [
          RUNTIME_SOURCE.replaceAll("() => {}", "(..._args: unknown[]) => {}"),
          "export const Param = (_name?: string | Record<string, unknown>) => (..._args: unknown[]) => {};",
          "export const Cookie = (_name?: string) => (..._args: unknown[]) => {};",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          'import { t } from "elysia";',
          "",
          "export const OrderParams = Type.Object({",
          '  id: Type.String({ pattern: "^ord_[a-z0-9]+$" }),',
          "}, { additionalProperties: false });",
          "",
          "export const OrderQuery = t.Object({",
          '  currency: t.UnionEnum(["USD", "JPY"]),',
          "}, { additionalProperties: false });",
          "",
          "export const OrderHeaders = Type.Object({",
          '  "x-tenant-id": Type.String({ format: "uuid" }),',
          "});",
          "",
          "export const OrderCookie = Type.Object({",
          "  session: Type.String({ minLength: 4 }),",
          "});",
          "",
          "export const CreateOrderBody = Type.Object({",
          "  amount: Type.Integer({ minimum: 1, maximum: 100000 }),",
          '  status: Type.Union([Type.Literal("PENDING"), Type.Literal("PAID")]),',
          "  memo: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),",
          "}, { additionalProperties: false });",
          "",
          "export const OrderErrorResponse = Type.Object({",
          "  reason: Type.String({ minLength: 1 }),",
          "}, { additionalProperties: false });",
          "",
          "export const AuditPassthrough = Type.Unknown();",
        ].join("\n"),
        "utf8",
      );
      // Bootstrap models.schema.ts placeholder or compile with zmodel first so TS resolves ../generated/models.schema.
      await mkdir(join(project, "generated"), { recursive: true });
      await writeFile(
        join(project, "generated/models.schema.ts"),
        [
          'import { Type } from "typebox";',
          'export const OrderStatusSchema = Type.Union([Type.Literal("PENDING"), Type.Literal("PAID")]);',
          "export const OrderRecordSchema = Type.Object({",
          "  id: Type.String(),",
          "  amount: Type.Integer(),",
          "  status: OrderStatusSchema,",
          "  memo: Type.Union([Type.String(), Type.Null()]),",
          "}, { additionalProperties: false });",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/contracts-barrel.ts"),
        'export { CreateOrderBody } from "./contracts";\n',
        "utf8",
      );
      await writeFile(
        join(project, "src/orders.controller.ts"),
        [
          'import { Body, Controller, Cookie, Headers, Module, Param, Post, Query } from "./runtime";',
          'import { CreateOrderBody } from "./contracts-barrel";',
          "import {",
          "  AuditPassthrough,",
          "  OrderCookie,",
          "  OrderErrorResponse,",
          "  OrderHeaders,",
          "  OrderParams,",
          "  OrderQuery,",
          '} from "./contracts";',
          'import { OrderRecordSchema } from "../generated/models.schema";',
          "",
          '@Controller("/orders")',
          "export class OrdersController {",
          "  @Post(\"/:id\", {",
          "    params: OrderParams,",
          "    query: OrderQuery,",
          "    headers: OrderHeaders,",
          "    cookie: OrderCookie,",
          "    body: CreateOrderBody,",
          "    responses: { 200: OrderRecordSchema, 202: AuditPassthrough, \"4XX\": OrderErrorResponse },",
          "  })",
          "  create(",
          '    @Param("id") id: string,',
          '    @Query({ name: "currency" }) _currency: string,',
          '    @Headers("x-tenant-id") _tenantId: string,',
          '    @Cookie("session") _session: string,',
          "    @Body() body: { amount: number; status: \"PENDING\" | \"PAID\"; memo: string | null },",
          "    ctx: { set: { status?: number } },",
          "  ) {",
          "    if (body.amount === 404) {",
          "      ctx.set.status = 404;",
          '      return { reason: "order_missing" };',
          "    }",
          "    if (body.amount === 500) {",
          "      return { invalidOutputShape: true };",
          "    }",
          "    if (body.amount === 202) {",
          "      ctx.set.status = 202;",
          "      return { queued: true, arbitrary: [1, 2, 3] };",
          "    }",
          "    return { id, amount: body.amount, status: body.status, memo: body.memo };",
          "  }",
          "}",
          "",
          '@Module({ name: "orders", controllers: [OrdersController] })',
          "export class OrdersModule {}",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/ping.module.ts"),
        [
          'import { Controller, Get, Module } from "./runtime";',
          'import { Type } from "typebox";',
          "export const PingResponse = Type.Object({ pong: Type.Boolean() }, { additionalProperties: false });",
          '@Controller("/ping")',
          "export class PingController {",
          '  @Get("/", { effect: false, responses: { 200: PingResponse } })',
          "  ping() { return { pong: true }; }",
          "}",
          '@Module({ name: "ping", controllers: [PingController] })',
          "export class PingModule {}",
        ].join("\n"),
        "utf8",
      );

      const cache = createDependencyGraphCache();
      const compileOpts = {
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        zmodel: join(project, "schema.zmodel"),
        generateValidators: true,
        requireRouteContracts: false,
        strict: false,
        cache,
      };
      const first = await compileProject(compileOpts);
      expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(first.written).toContain(join(project, "generated/validators.ts"));

      const appCode = await readFile(join(project, "generated/application.ts"), "utf8");
      const validatorsCode = await readFile(join(project, "generated/validators.ts"), "utf8");
      expect(appCode).toContain("__aotValidate_CreateOrderBody");
      expect(appCode).toContain("__aotValidate_OrderRecordSchema");
      expect(appCode).toContain("validators: { body: __aotValidate_CreateOrderBody");
      expect(appCode).not.toContain('from "typebox');
      expect(validatorsCode).toContain("export const ROUTE_VALIDATORS");
      expect(validatorsCode).not.toContain('from "typebox');

      const checked = await checkProject(compileOpts);
      expect(checked.upToDate, checked.mismatches.join(", ")).toBe(true);

      // Modify only ping.module.ts and verify incremental cache reuses `orders` while retaining all `orders` route validators!
      await writeFile(
        join(project, "src/ping.module.ts"),
        (await readFile(join(project, "src/ping.module.ts"), "utf8")).replace("pong: true", "pong: false"),
        "utf8",
      );
      const second = await compileProject({
        ...compileOpts,
        changedPaths: [join(project, "src/ping.module.ts")],
      });
      expect(second.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(second.stats?.reusedModules).toContain("orders");
      const secondAppCode = await readFile(join(project, "generated/application.ts"), "utf8");
      expect(secondAppCode).toContain("__aotValidate_CreateOrderBody");
      expect(secondAppCode).toContain("__aotValidate_OrderRecordSchema");

      // Modify external contracts.ts (leaving orders.controller.ts untouched) and verify incremental cache invalidates `orders` and updates the emitted validator constraint!
      await writeFile(
        join(project, "src/contracts.ts"),
        (await readFile(join(project, "src/contracts.ts"), "utf8")).replace("maximum: 100000", "maximum: 250000"),
        "utf8",
      );
      const third = await compileProject({
        ...compileOpts,
        changedPaths: [join(project, "src/contracts.ts")],
      });
      expect(third.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(third.stats?.reanalyzedModules).toContain("orders");
      const thirdAppCode = await readFile(join(project, "generated/application.ts"), "utf8");
      expect(thirdAppCode).toContain("250000");

      // Dynamically load generated/application.ts into zero-Elysia createBunNativeApplication with requireStaticValidators: true!
      const generatedApp = await import(`${pathToFileURL(join(project, "generated/application.ts")).href}?t=${Date.now()}`) as {
        createCompiledModules: () => readonly unknown[];
      };
      const bunNativeMod = await import(pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href) as {
        createBunNativeApplication: (opts: {
          modules: readonly unknown[];
          requireStaticValidators?: boolean;
          requestContext?: (req: Request, httpCtx: unknown) => unknown;
        }) => {
          initialize: () => Promise<void>;
          destroy: () => Promise<void>;
          fetch: (request: Request) => Response | Promise<Response>;
        };
      };
      const app = bunNativeMod.createBunNativeApplication({
        modules: generatedApp.createCompiledModules(),
        requireStaticValidators: true,
        requestContext: (_req, httpCtx) => httpCtx,
      });

      try {
        await app.initialize();
        const validReq = new Request("http://localhost/orders/ord_abc123?currency=JPY", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-tenant-id": "550e8400-e29b-41d4-a716-446655440000",
            cookie: "session=sess_9876",
          },
          body: JSON.stringify({ amount: 2500, status: "PAID", memo: null }),
        });
        const okRes = await app.fetch(validReq);
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({
          id: "ord_abc123",
          amount: 2500,
          status: "PAID",
          memo: null,
        });

        // Invalid path param -> 422
        const badParamRes = await app.fetch(new Request("http://localhost/orders/BAD-ID?currency=JPY", {
          method: "POST",
          headers: validReq.headers,
          body: JSON.stringify({ amount: 100, status: "PENDING", memo: null }),
        }));
        expect(badParamRes.status).toBe(422);

        // Invalid header UUID -> 422
        const badHeaderRes = await app.fetch(new Request("http://localhost/orders/ord_abc123?currency=JPY", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-tenant-id": "not-a-uuid",
            cookie: "session=sess_9876",
          },
          body: JSON.stringify({ amount: 100, status: "PENDING", memo: null }),
        }));
        expect(badHeaderRes.status).toBe(422);

        // 4XX status-family response contract passes valid OrderErrorResponse
        const notFoundRes = await app.fetch(new Request("http://localhost/orders/ord_abc123?currency=USD", {
          method: "POST",
          headers: validReq.headers,
          body: JSON.stringify({ amount: 404, status: "PENDING", memo: "check" }),
        }));
        expect(notFoundRes.status).toBe(404);
        expect(await notFoundRes.json()).toEqual({ reason: "order_missing" });

        // 202 opaque response passes arbitrary JSON while 200 enforces ZModel OrderRecordSchema
        const acceptedRes = await app.fetch(new Request("http://localhost/orders/ord_abc123?currency=USD", {
          method: "POST",
          headers: validReq.headers,
          body: JSON.stringify({ amount: 202, status: "PENDING", memo: null }),
        }));
        expect(acceptedRes.status).toBe(202);
        expect(await acceptedRes.json()).toEqual({ queued: true, arbitrary: [1, 2, 3] });

        const invalidOutRes = await app.fetch(new Request("http://localhost/orders/ord_abc123?currency=USD", {
          method: "POST",
          headers: validReq.headers,
          body: JSON.stringify({ amount: 500, status: "PENDING", memo: null }),
        }));
        expect(invalidOutRes.status).toBe(500);
        expect(await invalidOutRes.json()).toMatchObject({ code: "RESPONSE_VALIDATION_ERROR" });
      } finally {
        await app.destroy();
      }

      // Disabling generateRouteValidators omits inline validators block cleanly.
      const disabled = await compileProject({
        ...compileOpts,
        generateRouteValidators: false,
        generateValidators: false,
      });
      expect(disabled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const disabledCode = await readFile(join(project, "generated/application.ts"), "utf8");
      expect(disabledCode).not.toContain("__aotValidate_");
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("integrates with renderDeliveryHttpEntry, buildDeliveryProject, bundleEdgeFunctionArtifact(verifyZeroEval), and bun build --compile --aot --trim", async () => {
    // 1. Verify renderDeliveryHttpEntry forwards host.routes while protecting APPLICATION_RUNTIME_PROBE_PATH against :param hijacking.
    const httpEntry = renderDeliveryHttpEntry("/app/generated", "/app/src/host.ts", false);
    expect(httpEntry).toContain("routes?: Readonly<Record<string,");
    expect(httpEntry).toContain(`deliveryRoutes[${JSON.stringify(APPLICATION_RUNTIME_PROBE_PATH)}] = probeHandlers;`);
    expect(httpEntry).toContain("...(deliveryRoutes ? { routes: deliveryRoutes } : {})");
    const entrySafety = await scanGeneratedArtifacts({ "delivery-http-entry.ts": httpEntry }, true);
    expect(entrySafety).toEqual([]);

    // 2. Verify verifyZeroEvalEdgeBundle rejects executable eval/new Function/ElysiaAdapter (including template interpolations) without false-positiving on comments or string literals.
    expect(() => verifyZeroEvalEdgeBundle('const f = new Function("return 1");', "bad-fn")).toThrow(/new Function/);
    expect(() => verifyZeroEvalEdgeBundle('const x = eval("1 + 1");', "bad-eval")).toThrow(/eval/);
    expect(() => verifyZeroEvalEdgeBundle('const msg = `bad: ${eval("1")}`;', "bad-tpl-eval")).toThrow(/eval/);
    expect(() => verifyZeroEvalEdgeBundle("const adapter = ElysiaAdapter;", "bad-elysia")).toThrow(/ElysiaAdapter/);
    expect(() => verifyZeroEvalEdgeBundle(
      ['// new Function("ignored") and eval("ignored")', 'const err = "do not call eval(x) or new Function(x) or ElysiaAdapter";'].join("\n"),
      "safe-strings",
    )).not.toThrow();

    // 3. Full compiler -> delivery build -> zero-eval Edge bundle -> Bun 1.5 AOT binary (--compile --aot --trim) & --disallow-code-generation-from-strings!
    const project = await mkdtemp(join(tmpdir(), "compiler-zero-eval-delivery-"));
    try {
      await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
      await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
      await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
      await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
      await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
      await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));
      await mkdir(join(project, "src"), { recursive: true });

      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "zero-eval-aot-app", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );
      await writeFile(
        join(project, "src/runtime.ts"),
        RUNTIME_SOURCE.replaceAll("() => {}", "(..._args: unknown[]) => {}"),
        "utf8",
      );
      await writeFile(
        join(project, "src/invoices.ts"),
        [
          'import { Body, Controller, Module, Post } from "./runtime";',
          'import { Type } from "typebox";',
          "",
          "export const CreateInvoiceInput = Type.Object({",
          '  invoiceNo: Type.String({ pattern: "^INV-[0-9]{4}$" }),',
          "  cents: Type.Integer({ minimum: 100 }),",
          "}, { additionalProperties: false });",
          "",
          "export const InvoiceReceipt = Type.Object({",
          "  accepted: Type.Literal(true),",
          "  invoiceNo: Type.String(),",
          "  cents: Type.Integer(),",
          "}, { additionalProperties: false });",
          "",
          '@Controller("/invoices")',
          "export class InvoicesController {",
          '  @Post("/", { body: CreateInvoiceInput, responses: { 200: InvoiceReceipt } })',
          "  create(@Body() body: { invoiceNo: string; cents: number }) {",
          "    return { accepted: true as const, invoiceNo: body.invoiceNo, cents: body.cents };",
          "  }",
          "}",
          "",
          '@Module({ name: "invoices", controllers: [InvoicesController] })',
          "export class InvoicesModule {}",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/host.ts"),
        [
          'import { createBunNativeApplication, type BunNativeCompiledModule } from "@supacloud/host";',
          "export async function createDeliveryApplication(modules: BunNativeCompiledModule[]) {",
          "  const app = createBunNativeApplication({ modules, requireStaticValidators: true });",
          "  await app.initialize();",
          "  return {",
          "    fetch: app.fetch,",
          "    routes: app.routes,",
          "    close: () => app.destroy(),",
          "  };",
          "}",
        ].join("\n"),
        "utf8",
      );

      const compileOptions = {
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        strict: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        generateValidators: true,
      };
      const compiled = await compileProject(compileOptions);
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const builtDelivery = await buildDeliveryProject(compileOptions, {
        version: 1,
        build: { httpApplications: [{ target: "api", source: "host.ts" }] },
      });
      expect(builtDelivery.ok, JSON.stringify(builtDelivery.diagnostics)).toBe(true);

      // Bundle an Edge Function entrypoint using the compiler-emitted application.ts + createBunNativeApplication with verifyZeroEval: true!
      await writeFile(
        join(project, "src/edge-entry.ts"),
        [
          'import { createBunNativeApplication } from "@supacloud/host";',
          'import { createCompiledModules } from "../generated/application";',
          "const app = createBunNativeApplication({ modules: createCompiledModules(), requireStaticValidators: true });",
          "await app.initialize();",
          "export default { fetch: app.fetch };",
        ].join("\n"),
        "utf8",
      );
      const edgeBundle = await bundleEdgeFunctionArtifact({
        entrypoint: "src/edge-entry.ts",
        cwd: project,
        slug: "invoices-aot-edge",
        minify: false,
        verifyZeroEval: true,
      });
      expect(edgeBundle.code).toContain("__aotValidate_CreateInvoiceInput");
      expect(edgeBundle.code).not.toContain("ElysiaAdapter");
      expect(edgeBundle.code).not.toContain("new Function(");

      // Verify execution under `bun --disallow-code-generation-from-strings` AND compiled `bun build --compile --aot --trim` binary!
      const standaloneEntry = join(project, "src/standalone-check.ts");
      await writeFile(
        standaloneEntry,
        [
          'import { createBunNativeApplication } from "@supacloud/host";',
          'import { createCompiledModules } from "../generated/application";',
          "const app = createBunNativeApplication({ modules: createCompiledModules(), requireStaticValidators: true });",
          "await app.initialize();",
          'const ok = await app.fetch(new Request("http://localhost/invoices", {',
          '  method: "POST",',
          '  headers: { "content-type": "application/json" },',
          '  body: JSON.stringify({ invoiceNo: "INV-2026", cents: 500 }),',
          "}));",
          'const bad = await app.fetch(new Request("http://localhost/invoices", {',
          '  method: "POST",',
          '  headers: { "content-type": "application/json" },',
          '  body: JSON.stringify({ invoiceNo: "INVALID", cents: 10 }),',
          "}));",
          "const body = await ok.json() as { accepted: boolean; invoiceNo: string; cents: number };",
          "await app.destroy();",
          "if (ok.status !== 200 || bad.status !== 422 || !body.accepted) process.exit(1);",
          "console.log(JSON.stringify({ ok: ok.status, bad: bad.status, invoiceNo: body.invoiceNo }));",
        ].join("\n"),
        "utf8",
      );

      const noEvalRun = spawnSync(
        process.execPath,
        ["--disallow-code-generation-from-strings", standaloneEntry],
        { cwd: project, encoding: "utf8" },
      );
      expect(noEvalRun.status, `${noEvalRun.stdout}\n${noEvalRun.stderr}`).toBe(0);
      expect(JSON.parse(noEvalRun.stdout.trim())).toEqual({ ok: 200, bad: 422, invoiceNo: "INV-2026" });

      const binaryPath = join(project, "invoices-aot-bin");
      const aotCompile = spawnSync(
        process.execPath,
        ["build", standaloneEntry, "--compile", "--aot", "--trim", "--outfile", binaryPath],
        { cwd: project, encoding: "utf8" },
      );
      expect(aotCompile.status, `${aotCompile.stdout}\n${aotCompile.stderr}`).toBe(0);

      const isolatedDir = await mkdtemp(join(tmpdir(), "compiler-aot-bin-run-"));
      try {
        const binRun = spawnSync(binaryPath, [], { cwd: isolatedDir, encoding: "utf8" });
        expect(binRun.status, binRun.stderr).toBe(0);
        expect(JSON.parse(binRun.stdout.trim())).toEqual({ ok: 200, bad: 422, invoiceNo: "INV-2026" });
      } finally {
        await rm(isolatedDir, { recursive: true, force: true });
      }
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("executes full 6-part compiler + bun-native AOT pipeline (decoders, serializers, $defs shorthand, @Job validators, tree-shaking, inspectAotCoverage & standalone binary)", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-full-6opt-aot-"));
    try {
      await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
      await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
      await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
      await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
      await writeElysiaTypeboxStub(join(project, "node_modules"));
      await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
      await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));
      await mkdir(join(project, "src"), { recursive: true });

      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "full-aot-6opt", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );
      await writeFile(
        join(project, "src/runtime.ts"),
        [
          RUNTIME_SOURCE.replaceAll("() => {}", "(..._args: unknown[]) => {}").replace("export const Query = (_name: string | Record<string, unknown>)", "export const Query = (_name?: string | Record<string, unknown>)"),
          "export const Param = (_name?: string | Record<string, unknown>) => (..._args: unknown[]) => {};",
          "export const Cookie = (_name?: string) => (..._args: unknown[]) => {};",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          'import { t } from "@supacloud/host";',
          "",
          "export enum TierCode { Basic = 1, Pro = 2 }",
          "",
          "const ItemTag = Type.Object({",
          "  label: Type.String({ minLength: 1 }),",
          "}, { $id: \"ItemTag\", additionalProperties: false });",
          "",
          "export const SearchParams = t.Object({",
          "  orgId: t.IntegerString({ minimum: 1 }),",
          "}, { additionalProperties: false });",
          "",
          "export const SearchQuery = t.Object({",
          "  page: t.Numeric({ minimum: 1, default: 1 }),",
          "  active: t.BooleanString({ default: true }),",
          "  tier: t.Optional(t.NumericEnum(TierCode)),",
          "  tags: t.Optional(t.ArrayString(t.String({ minLength: 1 }))),",
          "  filter: t.Optional(t.ObjectString({ minScore: t.Number({ minimum: 0 }) })),",
          "}, { additionalProperties: false });",
          "",
          "export const SearchResponse = Type.Object({",
          "  orgId: Type.Integer(),",
          "  page: Type.Number(),",
          "  active: Type.Boolean(),",
          "  tag: Type.Ref(\"ItemTag\"),",
          "}, { additionalProperties: false, $defs: { ItemTag } });",
          "",
          "export const ReindexJobInput = Type.Object({",
          "  orgId: Type.Integer({ minimum: 1 }),",
          "}, { additionalProperties: false });",
          "",
          "export const ReindexJobOutput = Type.Object({",
          "  indexed: Type.Integer({ minimum: 0 }),",
          "}, { additionalProperties: false });",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/search.module.ts"),
        [
          'import { Controller, Get, Injectable, Job, Module, Param, Query } from "./runtime";',
          'import { ReindexJobInput, ReindexJobOutput, SearchParams, SearchQuery, SearchResponse } from "./contracts";',
          "",
          '@Job({ name: "search.reindex", input: ReindexJobInput, output: ReindexJobOutput })',
          "export class SearchReindexJob {",
          "  async run(input: { orgId: number }) {",
          "    return { indexed: input.orgId * 10 };",
          "  }",
          "}",
          "",
          '@Injectable({ scope: "application" })\n@Controller("/orgs")',
          "export class SearchController {",
          '  @Get("/:orgId/items", {',
          "    effect: false,",
          "    params: SearchParams,",
          "    query: SearchQuery,",
          "    responses: { 200: SearchResponse },",
          "  })",
          '  list(@Param("orgId") orgId: number, @Query({ name: "page" }) page: number, @Query({ name: "active" }) active: boolean) {',
          '    return { orgId, page, active, tag: { label: "verified" } };',
          "  }",
          "}",
          "",
          '@Module({ name: "search", providers: [SearchReindexJob], controllers: [SearchController], jobs: [SearchReindexJob] })',
          "export class SearchModule {}",
        ].join("\n"),
        "utf8",
      );

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        hostTarget: "bun-native",
        generateClient: true,
        generateOpenApi: true,
        requireStaticAot: true,
        requireRouteContracts: false,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const coverage = inspectAotCoverage(compiled.graph);
      expect(coverage.summary).toMatchObject({
        totalRoutes: 1,
        directFastRoutes: 1,
        pipelineRoutes: 0,
        fullyStaticRoutes: 1,
        fallbackRoutes: 0,
        totalJobs: 1,
        fullyStaticJobs: 1,
        fallbackJobs: 0,
      });

      const appCode = await readFile(join(project, "generated/application.ts"), "utf8");
      const manifestJson = JSON.parse(await readFile(join(project, "generated/app.manifest.json"), "utf8")) as {
        executionPlan: { host: { adapter: string; api: string; reflection: boolean; proxy: boolean } };
      };
      expect(manifestJson.executionPlan.host).toEqual({
        adapter: "bun-native",
        api: "1.5",
        reflection: false,
        proxy: false,
      });
      // Runtime TypeBox schemas from ./contracts are completely tree-shaken out of generated/application.ts!
      expect(appCode).not.toContain("../src/contracts");
      expect(appCode).toContain("__aotDecodeParams_SearchParams");
      expect(appCode).toContain("__aotDecodeQuery_SearchQuery");
      expect(appCode).toContain("__aotSerialize_SearchResponse");
      expect(appCode).toContain("__aotValidate_ReindexJobInput");
      expect(appCode).toContain("__aotValidate_ReindexJobOutput");
      expect(appCode).toContain('executionMode: "direct"');

      // Meanwhile client.ts and openapi.ts preserve full contract imports & schemas.
      const openApiCode = await readFile(join(project, "generated/openapi.ts"), "utf8");
      expect(openApiCode).toContain("SearchResponse");

      const generatedApp = await import(`${pathToFileURL(join(project, "generated/application.ts")).href}?t=${Date.now()}`) as {
        createCompiledModules: () => readonly unknown[];
      };
      const bunNativeMod = await import(pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href) as {
        createBunNativeApplication: (opts: {
          modules: readonly unknown[];
          requireStaticValidators?: boolean;
        }) => {
          initialize: () => Promise<void>;
          destroy: () => Promise<void>;
          fetch: (request: Request) => Response | Promise<Response>;
          executeJob: (name: string, input: unknown) => Promise<unknown>;
        };
      };
      const app = bunNativeMod.createBunNativeApplication({
        modules: generatedApp.createCompiledModules(),
        requireStaticValidators: true,
      });
      try {
        await app.initialize();
        const res = await app.fetch(
          new Request('http://localhost/orgs/42/items?page=3&active=false&tier=2&tags=a,b&filter=%7B%22minScore%22%3A1.5%7D'),
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          orgId: 42,
          page: 3,
          active: false,
          tag: { label: "verified" },
        });

        const badQuery = await app.fetch(new Request("http://localhost/orgs/42/items?page=0"));
        expect(badQuery.status).toBe(422);

        const jobResult = await app.executeJob("search.reindex", { orgId: 7 });
        expect(jobResult).toEqual({ indexed: 70 });

        await expect(app.executeJob("search.reindex", { orgId: 0 })).rejects.toThrow();
      } finally {
        await app.destroy();
      }

      // Verify compileStandaloneBunBinary builds and executes single-file native AOT binary
      const binEntry = join(project, "src/bin-entry.ts");
      await writeFile(
        binEntry,
        [
          'import { createBunNativeApplication } from "@supacloud/host";',
          'import { createCompiledModules } from "../generated/application";',
          "const app = createBunNativeApplication({ modules: createCompiledModules(), requireStaticValidators: true });",
          "await app.initialize();",
          'const res = await app.fetch(new Request("http://localhost/orgs/9/items?page=2&active=true"));',
          'const jobOut = await app.executeJob("search.reindex", { orgId: 5 });',
          "const payload = await res.json();",
          "await app.destroy();",
          "console.log(JSON.stringify({ status: res.status, payload, jobOut }));",
        ].join("\n"),
        "utf8",
      );
      const artifact = await compileStandaloneBunBinary({
        entrypoint: binEntry,
        outfile: join(project, "search-aot-bin"),
        cwd: project,
        mode: "aot",
        trim: true,
        minify: true,
      });
      expect(artifact.bytes).toBeGreaterThan(0);
      expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
      const binExec = spawnSync(artifact.outfile, [], { encoding: "utf8" });
      expect(binExec.status, binExec.stderr).toBe(0);
      expect(JSON.parse(binExec.stdout.trim())).toEqual({
        status: 200,
        payload: { orgId: 9, page: 2, active: true, tag: { label: "verified" } },
        jobOut: { indexed: 50 },
      });

      // Verify requireStaticAot fails closed when a route declares an uncompilable runtime Transform/Codec schema
      await writeFile(
        join(project, "src/contracts.ts"),
        [
          await readFile(join(project, "src/contracts.ts"), "utf8"),
          'export const DynamicTransformBody = Type.Codec(Type.String()).Decode((s) => s.trim()).Encode((s) => s);',
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/search.module.ts"),
        (await readFile(join(project, "src/search.module.ts"), "utf8"))
          .replace('SearchResponse } from "./contracts";', 'SearchResponse, DynamicTransformBody } from "./contracts";')
          .replace('import { Controller, Get, Injectable, Job, Module, Param, Query } from "./runtime";', 'import { Body, Controller, Get, Injectable, Job, Module, Param, Post, Query } from "./runtime";')
          .replace(
            '  @Get("/:orgId/items",',
            '  @Post("/transform", { body: DynamicTransformBody, responses: { 200: SearchResponse } })\n  transform(@Body() _raw: string) { return { orgId: 1, page: 1, active: true, tag: { label: "x" } }; }\n  @Get("/:orgId/items",',
          ),
        "utf8",
      );
      const failedAot = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        hostTarget: "bun-native",
        requireStaticAot: true,
        requireRouteContracts: false,
        strict: false,
      });
      expect(failedAot.diagnostics.some((d) => d.code === "aot-schema-fallback" && d.severity === "error" && d.errorCode === "SC4102" && Boolean(d.suggestion))).toBe(true);
      expect(failedAot.diagnostics.some((d) => d.code === "aot-codec-unsupported" && d.severity === "error" && d.errorCode === "SC4101" && Boolean(d.suggestion))).toBe(true);

      // Even without requireStaticAot, bun-native unconditionally emits SC4101 on runtime Codec/Transform
      const defaultBunNativeCodecCheck = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated-default"),
        requireRouteContracts: false,
        strict: false,
      });
      expect(defaultBunNativeCodecCheck.diagnostics.some((d) => d.code === "aot-codec-unsupported" && d.errorCode === "SC4101" && d.severity === "error")).toBe(true);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("compiles static headers & cookie decoders, Tuple/Record/allOf schemas, and normalize single-pass response projection", async () => {
    const project = await mkdtemp(join(tmpdir(), "supacloud-headers-cookie-aot-"));
    try {
      await mkdir(join(project, "src"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../node_modules"), join(project, "node_modules"));
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": []'),
        "utf8",
      );
      await writeFile(
        join(project, "src/runtime.ts"),
        [
          "export function Module(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Controller(_p?: string, _o?: unknown): ClassDecorator { return () => {}; }",
          "export function Get(_p?: string, _o?: unknown): MethodDecorator { return () => {}; }",
          "export function Headers(_n?: string): ParameterDecorator { return () => {}; }",
          "export function Cookie(_n?: string): ParameterDecorator { return () => {}; }",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          "const t = {",
          "  Numeric: (opts?: Record<string, unknown>) => Type.Number({ ...opts, 'x-supacloud-http-coerce': 'numeric' }),",
          "  BooleanString: (opts?: Record<string, unknown>) => Type.Boolean({ ...opts, 'x-supacloud-http-coerce': 'boolean' }),",
          "};",
          "const BaseHeader = Type.Object({ 'X-Org-Id': t.Numeric({ minimum: 1 }) });",
          "export const ReqHeaders = Type.Intersect([BaseHeader, Type.Object({ 'x-debug': Type.Optional(t.BooleanString({ default: false })) })]);",
          "export const ReqCookie = Type.Object({ theme: Type.Union([Type.Literal('dark'), Type.Literal('light')]), retries: Type.Optional(t.Numeric({ default: 2 })) });",
          "export const ProjectedRes = Type.Object({",
          "  orgId: Type.Integer(),",
          "  debug: Type.Boolean(),",
          "  theme: Type.String(),",
          "  retries: Type.Number(),",
          "  pair: Type.Tuple([Type.String(), Type.Integer()]),",
          "  scores: Type.Record(Type.String(), Type.Number()),",
          "}, { additionalProperties: false });",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/app.module.ts"),
        [
          'import { Controller, Cookie, Get, Headers, Module } from "./runtime";',
          'import { ProjectedRes, ReqCookie, ReqHeaders } from "./contracts";',
          '@Controller("/prefs")',
          "export class PrefsController {",
          '  @Get("/", { headers: ReqHeaders, cookie: ReqCookie, responses: { 200: ProjectedRes } })',
          '  read(@Headers("X-Org-Id") orgId: number, @Headers("x-debug") debug: boolean, @Cookie() cookie: { theme: string; retries: number }) {',
          '    return { orgId, debug, theme: cookie.theme, retries: cookie.retries, pair: ["ok", 7], scores: { a: 1.5 }, internalSecret: "MUST_BE_STRIPPED" };',
          "  }",
          "}",
          '@Module({ name: "prefs", controllers: [PrefsController] })',
          "export class PrefsModule {}",
        ].join("\n"),
        "utf8",
      );

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        requireStaticAot: true,
        requireRouteContracts: false,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const appCode = await readFile(join(project, "generated/application.ts"), "utf8");
      expect(appCode).toContain("__aotDecodeHeaders_ReqHeaders");
      expect(appCode).toContain("__aotDecodeCookie_ReqCookie");
      expect(appCode).toContain("__aotSerialize_ProjectedRes");
      expect(appCode).not.toContain("../src/contracts");

      const mod = (await import(join(project, "generated/application.ts"))) as {
        createCompiledModules: () => Array<{
          controllers: Array<{
            routes: Array<{
              decoders?: {
                headers?: (h: Headers) => Record<string, unknown> | undefined;
                cookie?: (c: string | null) => Record<string, unknown> | undefined;
              };
              serializers?: {
                responses?: Record<string, (v: unknown, normalize?: boolean) => string | undefined>;
              };
            }>;
          }>;
        }>;
      };
      const route = mod.createCompiledModules()[0]!.controllers[0]!.routes[0]!;
      const decodedHeaders = route.decoders?.headers?.(new Headers({ "X-Org-Id": "42", Authorization: "Bearer tok" }));
      expect(decodedHeaders).toEqual({ "x-org-id": 42, "x-debug": false, authorization: "Bearer tok" });
      const decodedCookie = route.decoders?.cookie?.("theme=dark");
      expect(decodedCookie).toEqual({ theme: "dark", retries: 2 });

      const serializer = route.serializers?.responses?.["200"]!;
      const candidate = {
        orgId: 42,
        debug: false,
        theme: "dark",
        retries: 2,
        pair: ["ok", 7],
        scores: { a: 1.5 },
        internalSecret: "MUST_BE_STRIPPED",
      };
      // normalize: false rejects extra undeclared keys on additionalProperties: false
      expect(serializer(candidate, false)).toBeUndefined();
      // normalize: true strips undeclared keys in single pass without runtime schemas
      const normalizedJson = serializer(candidate, true);
      expect(normalizedJson).toBeDefined();
      expect(JSON.parse(normalizedJson!)).toEqual({
        orgId: 42,
        debug: false,
        theme: "dark",
        retries: 2,
        pair: ["ok", 7],
        scores: { a: 1.5 },
      });
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });

  test("emits zero per-request Set/Object.keys allocations in HTTP decoders, preserves monomorphic property order, strips prototype keys, and scans .ts bundles in verifyZeroEvalEdgeBundle", async () => {
    const smallParams = compileStaticHttpParamsDecoder({
      type: "object",
      properties: {
        tenantId: { type: "string" },
        orderId: { type: "string" },
      },
      required: ["tenantId", "orderId"],
    } as never, { exportName: "decodeOrderParams" });
    expect(smallParams.code).not.toContain("new Set");
    expect(smallParams.code).not.toContain("Object.keys");

    const wideQuery = compileStaticHttpQueryDecoder({
      type: "object",
      properties: {
        page: { type: "number", [HTTP_COERCE_META_KEY]: "numeric", default: 1 },
        pageSize: { type: "number", [HTTP_COERCE_META_KEY]: "numeric", default: 20 },
        status: { type: "string" },
        region: { type: "string" },
        keyword: { type: "string" },
      },
      required: ["status"],
    } as never, { exportName: "decodeWideQuery" });
    // >4 declared keys hoists ReadonlySet once at module top level and never allocates Set/Object.keys inside function body
    expect(wideQuery.code).toContain("const __scDecSet0: ReadonlySet<string> = new Set<string>");
    const fnBody = wideQuery.code.slice(wideQuery.code.indexOf("export function decodeWideQuery"));
    expect(fnBody).not.toContain("new Set");
    expect(fnBody).not.toContain("Object.keys");

    const tmp = await mkdtemp(join(tmpdir(), "sc-http-dec-order-"));
    try {
      const decFile = join(tmp, "decoders.ts");
      await writeFile(decFile, `${smallParams.code}\n${wideQuery.code}`, "utf8");
      // verifyZeroEvalEdgeBundle must cleanly parse TypeScript syntax when given a .ts label under Bun
      expect(() => verifyZeroEvalEdgeBundle(`${smallParams.code}\n${wideQuery.code}`, "generated/decoders.ts")).not.toThrow();
      expect(() =>
        verifyZeroEvalEdgeBundle(
          `export type Check = (v: unknown) => boolean;\nexport const bad = () => import("./dyn.ts");`,
          "generated/bad.ts",
        ),
      ).toThrow(/import/);

      const mod = (await import(pathToFileURL(decFile).href)) as {
        decodeOrderParams: (raw: Record<string, string>) => Record<string, unknown> | undefined;
        decodeWideQuery: (url: string) => Record<string, unknown> | undefined;
      };

      // Declared keys always occupy the leading property slots in schema order even when random marketing params precede them
      const q1 = mod.decodeWideQuery("/orders?utm_source=ad&fbclid=xyz&status=paid&region=jp&keyword=ocr");
      const q2 = mod.decodeWideQuery("/orders?_t=170000&status=pending&page=3&region=us&keyword=ai");
      expect(q1).toBeDefined();
      expect(q2).toBeDefined();
      expect(Object.keys(q1!).slice(0, 5)).toEqual(["page", "pageSize", "status", "region", "keyword"]);
      expect(Object.keys(q2!).slice(0, 5)).toEqual(["page", "pageSize", "status", "region", "keyword"]);
      expect(q1!["utm_source"]).toBe("ad");

      // Prototype pollution keys are stripped from open params and query objects
      const pollutedInput = JSON.parse('{"tenantId":"t_1","orderId":"o_9","__proto__":{"admin":true},"constructor":"bad","prototype":"bad","extra":"kept"}') as Record<string, string>;
      const cleanParams = mod.decodeOrderParams(pollutedInput);
      expect(cleanParams).toEqual({ tenantId: "t_1", orderId: "o_9", extra: "kept" });
      expect(Object.prototype.hasOwnProperty.call(cleanParams, "__proto__")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(cleanParams, "constructor")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(cleanParams, "prototype")).toBe(false);

      const pollutedQuery = mod.decodeWideQuery("/orders?status=paid&__proto__=polluted&constructor=bad&prototype=bad&custom=ok");
      expect(pollutedQuery?.["custom"]).toBe("ok");
      expect(Object.prototype.hasOwnProperty.call(pollutedQuery, "__proto__")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(pollutedQuery, "constructor")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(pollutedQuery, "prototype")).toBe(false);

      // Missing required field returns undefined cleanly
      expect(mod.decodeWideQuery("/orders?utm_source=ad")).toBeUndefined();
      // Query-less URL works when all fields have defaults/optional
      const allDefault = compileStaticHttpQueryDecoder({
        type: "object",
        properties: { page: { type: "number", [HTTP_COERCE_META_KEY]: "numeric", default: 1 } },
      } as never, { exportName: "decodeOptionalQuery" });
      const optFile = join(tmp, "opt.ts");
      await writeFile(optFile, allDefault.code, "utf8");
      const optMod = (await import(pathToFileURL(optFile).href)) as {
        decodeOptionalQuery: (url: string) => Record<string, unknown> | undefined;
      };
      expect(optMod.decodeOptionalQuery("/orders")).toEqual({ page: 1 });
      expect(optMod.decodeOptionalQuery("/orders?")).toEqual({ page: 1 });
      expect(optMod.decodeOptionalQuery("/orders?#top")).toEqual({ page: 1 });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("resolves <Schema>.properties.<field> and <Schema>.properties['<field>'] statically without SC4102 fallback", async () => {
    const project = await mkdtemp(join(tmpdir(), "supacloud-props-aot-"));
    try {
      await mkdir(join(project, "node_modules"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "src/runtime.ts"),
        [
          "export function Module(_meta: unknown): ClassDecorator { return () => {}; }",
          "export function Injectable(_meta?: unknown): ClassDecorator { return () => {}; }",
          "export function Controller(_path?: string): ClassDecorator { return () => {}; }",
          "export function Post(_path?: string, _meta?: unknown): MethodDecorator { return () => {}; }",
          "export function Body(): ParameterDecorator { return () => {}; }",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          "export const OrderModelSchema = Type.Object({",
          "  title: Type.String({ minLength: 1 }),",
          "  orderId: Type.String({ minLength: 1 }),",
          "});",
          "export const CheckoutInput = Type.Object({",
          "  title: OrderModelSchema.properties.title,",
          '  altTitle: OrderModelSchema.properties["title"],',
          "  orderId: Type.Optional(OrderModelSchema.properties.orderId),",
          "}, { additionalProperties: false });",
          "export const CheckoutOutput = Type.Object({ ok: Type.Boolean() });",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/checkout.module.ts"),
        [
          'import { Body, Controller, Injectable, Module, Post } from "./runtime";',
          'import { CheckoutInput, CheckoutOutput } from "./contracts";',
          "@Injectable()",
          '@Controller("/checkout")',
          "export class CheckoutController {",
          '  @Post("/", { body: CheckoutInput, responses: { 200: CheckoutOutput } })',
          "  execute(@Body() _body: { title: string; altTitle: string; orderId?: string }) { return { ok: true }; }",
          "}",
          '@Module({ name: "checkout", controllers: [CheckoutController] })',
          "export class CheckoutModule {}",
        ].join("\n"),
        "utf8",
      );

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        hostTarget: "bun-native",
        aotProfile: "strict",
        requireStaticAot: true,
        warnOnAotFallback: true,
        strict: false,
      });
      const fallbackDiags = compiled.diagnostics.filter((d) => d.errorCode === "SC4102" || d.errorCode === "SC4101");
      expect(fallbackDiags).toEqual([]);
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const coverage = inspectAotCoverage(compiled.graph);
      expect(coverage.summary.fallbackRoutes).toBe(0);
      expect(coverage.summary.fullyStaticRoutes).toBe(1);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });
});
