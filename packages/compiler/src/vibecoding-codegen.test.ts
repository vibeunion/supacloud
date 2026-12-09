import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  analyzeProject,
  checkProject,
  compileDataCatalog,
  compileProject,
  generateEnvModule,
  generateFeatureManifestFromGraph,
  generateModelSchemasFromCatalog,
  generateSlicesRegistryFromGraph,
  generateTypedCommandTxFromCatalog,
  loadSupacloudConfig,
  renderApplication,
  renderOpenApi,
  type ApplicationGraph,
} from "./index";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const SAMPLE_ZMODEL = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
plugin policy {
  provider = "@zenstackhq/plugin-policy"
}
type Principal {
  id String
  tenantId String
  @@auth()
}
enum OrderState {
  draft
  approved
}
model Order {
  id String @id
  tenantId String @map("tenant_id")
  title String
  amount Float
  version Int @default(1)
  active Boolean @default(true)
  tags String[]
  note String?
  state OrderState @default(draft)
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
model InternalSecret {
  id String @id
  secret String
  @@ignore
}
`;

test("generateModelSchemasFromCatalog emits TypeBox schemas and skips @ignore models", async () => {
  const catalog = await compileDataCatalog({
    source: SAMPLE_ZMODEL,
    schemaPath: "zenstack/schema.zmodel",
    restExecution: "postrust",
    emitRestTypes: true,
  });
  const code = generateModelSchemasFromCatalog(catalog);
  expect(code).toContain("export const OrderStateSchema = Type.Union([Type.Literal(\"draft\"), Type.Literal(\"approved\")]);");
  expect(code).toContain("export const OrderSchema = Type.Object({");
  expect(code).toContain('"version": Type.Integer()');
  expect(code).toContain('"amount": Type.Number()');
  expect(code).toContain('"active": Type.Boolean()');
  expect(code).toContain('"tags": Type.Array(Type.String())');
  expect(code).toContain('"note": Type.Union([Type.String(), Type.Null()])');
  expect(code).toContain('"state": OrderStateSchema');
  expect(code).not.toContain("InternalSecret");
  expect(code).not.toMatch(/\bany\b/);
});

test("generateTypedCommandTxFromCatalog emits typed delegates and assertGeneratedCommandTx without any", async () => {
  const catalog = await compileDataCatalog({
    source: SAMPLE_ZMODEL,
    schemaPath: "zenstack/schema.zmodel",
    restExecution: "postrust",
  });
  const txCode = generateTypedCommandTxFromCatalog(catalog);
  expect(txCode).toContain("export interface OrderRow {");
  expect(txCode).toContain("readonly order: GeneratedModelDelegate<OrderRow>;");
  expect(txCode).toContain("export function assertGeneratedCommandTx(value: unknown): GeneratedCommandTx");
  expect(txCode).not.toContain("InternalSecret");
  expect(txCode).not.toContain("@supacloud/db/model-contract");
  expect(txCode).not.toMatch(/\bany\b/);
});

test("generateEnvModule produces strict env reader validating required, pattern, and enum", () => {
  const envCode = generateEnvModule({
    PORT: { required: true, pattern: "^[0-9]+$" },
    APP_ENV: { required: true, enum: ["development", "test", "production"] },
    OPTIONAL_TAG: { required: false },
  });
  expect(envCode).toContain("export interface GeneratedEnv");
  expect(envCode).toContain('readonly APP_ENV: "development" | "test" | "production";');
  expect(envCode).toContain("readonly OPTIONAL_TAG?: string | undefined;");
  expect(envCode).toContain("export function readEnv(");
  expect(envCode).toContain("export const env: GeneratedEnv = {");
  expect(envCode).not.toMatch(/\bany\b/);
});

test("generateFeatureManifestFromGraph summarizes module routes, commands, queries, and tags", () => {
  const graph: ApplicationGraph = {
    modules: [{
      name: "orders",
      className: "OrdersModule",
      file: "src/features/orders/orders.module.ts",
      line: 1,
      tags: ["type:feature"],
      imports: [],
      exports: [],
      providers: [],
      controllers: [{
        className: "OrdersController",
        file: "src/features/orders/orders.controller.ts",
        importPath: "./orders.controller",
        path: "/orders",
        scope: "request",
        deps: [],
        routes: [{
          method: "POST",
          path: "/:id/approve",
          handler: "approve",
          permission: "orders:approve",
          command: "ApproveOrder",
          idempotency: "required",
          tags: ["orders.list", "orders.detail"],
        }],
      }],
      commands: [{
        className: "ApproveOrder",
        name: "orders.approve",
        permission: "orders:approve",
        transaction: "required",
        idempotency: "required",
        audit: "orders.approved",
        rpc: "modelOrders",
      }],
      queries: [{
        className: "ListOrdersQuery",
        name: "orders.list",
        permission: "orders:read",
        tenantScope: "required",
      }],
    }],
    externalTokens: [],
    diagnostics: [],
  };
  const manifest = generateFeatureManifestFromGraph(graph);
  expect(manifest).toContain("export const FEATURE_MANIFEST =");
  expect(manifest).toContain('"POST /orders/:id/approve": [\n    "orders.list",\n    "orders.detail"\n  ]');
});

test("compileProject resolves STANDARD_GOVERNANCE_ERRORS/withStandardErrors and emits zmodel/env/manifest artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "compiler-vibe-"));
  tempDirs.push(root);
  const srcDir = join(root, "src");
  const outDir = join(root, "generated");
  const zmodelDir = join(root, "zenstack");
  await mkdir(srcDir, { recursive: true });
  await mkdir(zmodelDir, { recursive: true });

  const repo = resolve(import.meta.dir, "../../..");
  const nodeModules = join(root, "node_modules");
  await mkdir(join(nodeModules, "@supacloud"), { recursive: true });
  await symlink(join(repo, "packages/app"), join(nodeModules, "@supacloud/app"));
  await symlink(join(repo, "packages/compiler/node_modules/typebox"), join(nodeModules, "typebox"));
  await symlink(join(repo, "packages/elysia/node_modules/effect"), join(nodeModules, "effect"));
  await symlink(join(repo, "packages/elysia/node_modules/elysia"), join(nodeModules, "elysia"));

  await writeFile(join(zmodelDir, "schema.zmodel"), SAMPLE_ZMODEL);
  await writeFile(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      strict: true,
      experimentalDecorators: true,
      skipLibCheck: true,
      noEmit: true,
    },
    include: ["src/**/*.ts", "generated/**/*.ts"],
  }));

  await writeFile(join(srcDir, "orders.contracts.ts"), `import { t } from "elysia";

export const IdParams = t.Object({ id: t.String() });
export const OrderOut = t.Object({ id: t.String() });
`);

  await writeFile(join(srcDir, "orders.module.ts"), `import { Effect } from "effect";
import {
  Controller, Get, Module, Post, Param,
  STANDARD_GOVERNANCE_ERRORS, withStandardErrors,
  type StandardGovernanceError,
} from "@supacloud/app/core";
import { IdParams, OrderOut } from "./orders.contracts";

type DomainError = StandardGovernanceError | { readonly _tag: "ORDER_ALREADY_CLOSED" };

@Controller("/orders")
export class OrdersController {
  @Get("/:id", {
    params: IdParams,
    responses: { 200: OrderOut },
    effect: {
      required: true,
      dependencies: [],
      errors: STANDARD_GOVERNANCE_ERRORS,
      retry: "none",
    },
  })
  getOne(@Param("id") id: string): Effect.Effect<{ id: string }, StandardGovernanceError, never> {
    return Effect.succeed({ id });
  }

  @Post("/:id/close", {
    params: IdParams,
    idempotency: "none",
    invalidateTags: ["orders.list", "orders.detail"],
    responses: { 200: OrderOut },
    effect: {
      required: true,
      dependencies: [],
      errors: withStandardErrors([{ tag: "ORDER_ALREADY_CLOSED", status: 409, code: "ORDER_ALREADY_CLOSED" }]),
      retry: "none",
    },
  })
  close(@Param("id") id: string): Effect.Effect<{ id: string }, DomainError, never> {
    return Effect.succeed({ id });
  }
}

@Module({
  name: "app",
  tags: ["type:app"],
  controllers: [OrdersController],
})
export class AppModule {}
`);

  const compiled = await compileProject({
    rootDir: srcDir,
    outDir,
    strict: true,
    generateClient: true,
    zmodel: "zenstack/schema.zmodel",
    envSchema: { PORT: { required: false, pattern: "^[0-9]+$" } },
    generateFeatureManifest: true,
  });

  const errors = compiled.diagnostics.filter((d) => d.severity === "error");
  expect(errors).toEqual([]);
  expect(compiled.written.some((p) => p.endsWith("models.schema.ts"))).toBe(true);
  expect(compiled.written.some((p) => p.endsWith("tx.ts"))).toBe(true);
  expect(compiled.written.some((p) => p.endsWith("env.ts"))).toBe(true);
  expect(compiled.written.some((p) => p.endsWith("feature-manifest.ts"))).toBe(true);
  const featureManifestText = await readFile(join(outDir, "feature-manifest.ts"), "utf8");
  expect(featureManifestText).toContain("FEATURE_ROUTE_INVALIDATE_TAGS");
  expect(featureManifestText).toContain('"POST /orders/:id/close"');
  const clientText = await readFile(join(outDir, "client.ts"), "utf8");
  expect(clientText).toContain('"invalidateTags":["orders.list","orders.detail"]');

  const checkOk = await checkProject({
    rootDir: srcDir,
    outDir,
    strict: true,
    generateClient: true,
    zmodel: "zenstack/schema.zmodel",
    envSchema: { PORT: { required: false, pattern: "^[0-9]+$" } },
    generateFeatureManifest: true,
  });
  expect(checkOk.upToDate).toBe(true);

  // Drift check must detect manual modification of generated/models.schema.ts
  await writeFile(join(outDir, "models.schema.ts"), (await readFile(join(outDir, "models.schema.ts"), "utf8")) + "\n// drift\n");
  const checkDrift = await checkProject({
    rootDir: srcDir,
    outDir,
    strict: true,
    generateClient: true,
    zmodel: "zenstack/schema.zmodel",
    envSchema: { PORT: { required: false, pattern: "^[0-9]+$" } },
    generateFeatureManifest: true,
  });
  expect(checkDrift.upToDate).toBe(false);
  expect(checkDrift.mismatches.some((m) => m.includes("models.schema.ts"))).toBe(true);
}, 30_000);

test("loadSupacloudConfig falls back cleanly when @supacloud/compiler is absent in node_modules", async () => {
  const root = await mkdtemp(join(tmpdir(), "compiler-config-no-nm-"));
  tempDirs.push(root);
  await writeFile(
    join(root, "supacloud.config.ts"),
    `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  zmodel: "zenstack/schema.zmodel",
  generateFeatureManifest: true,
});
`,
    "utf8",
  );
  const loaded = await loadSupacloudConfig(root);
  expect(loaded.zmodel).toBe("zenstack/schema.zmodel");
  expect(loaded.generateFeatureManifest).toBe(true);

  await writeFile(
    join(root, "supacloud.config.ts"),
    `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  zmodel: "zenstack/v2.zmodel",
  generateFeatureManifest: false,
});
`,
    "utf8",
  );
  const reloaded = await loadSupacloudConfig(root);
  expect(reloaded.zmodel).toBe("zenstack/v2.zmodel");
  expect(reloaded.generateFeatureManifest).toBe(false);

  const reloadedAgain = await loadSupacloudConfig(root);
  expect(reloadedAgain.zmodel).toBe("zenstack/v2.zmodel");
  expect(reloadedAgain.generateFeatureManifest).toBe(false);
});

test("loadSupacloudConfig keeps returning updated config across repeated calls when node_modules exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "compiler-config-with-nm-"));
  tempDirs.push(root);
  await mkdir(join(root, "node_modules", "@supacloud"), { recursive: true });
  await symlink(resolve(import.meta.dir, ".."), join(root, "node_modules", "@supacloud", "compiler"));

  await writeFile(
    join(root, "supacloud.config.ts"),
    `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  zmodel: "zenstack/schema.zmodel",
  generateFeatureManifest: true,
});
`,
    "utf8",
  );
  const v1 = await loadSupacloudConfig(root);
  expect(v1.zmodel).toBe("zenstack/schema.zmodel");
  expect(v1.generateFeatureManifest).toBe(true);

  await writeFile(
    join(root, "supacloud.config.ts"),
    `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  zmodel: "zenstack/v2.zmodel",
  generateFeatureManifest: false,
});
`,
    "utf8",
  );
  const v2First = await loadSupacloudConfig(root);
  expect(v2First.zmodel).toBe("zenstack/v2.zmodel");
  expect(v2First.generateFeatureManifest).toBe(false);

  // Repeated call on the same v2 file must NOT revert to Bun's cached file:// v1 import.
  const v2Second = await loadSupacloudConfig(root);
  expect(v2Second.zmodel).toBe("zenstack/v2.zmodel");
  expect(v2Second.generateFeatureManifest).toBe(false);
});

test("generateSlicesRegistryFromGraph emits empty no-op and slice registry without any", async () => {
  const catalog = await compileDataCatalog({
    source: SAMPLE_ZMODEL,
    schemaPath: "zenstack/schema.zmodel",
    restExecution: "postrust",
  });
  const emptyGraph: ApplicationGraph = { modules: [], externalTokens: [], diagnostics: [] };
  const emptyCode = generateSlicesRegistryFromGraph(emptyGraph, {
    rootDir: "/app/src",
    outDir: "/app/generated",
    catalog,
  });
  expect(emptyCode).toContain("export const GENERATED_SLICE_MODELS = [] as const;");
  expect(emptyCode).toContain("export const GENERATED_SLICE_TOKENS = {} as const;");
  expect(emptyCode).toContain("return {};");

  const sliceGraph: ApplicationGraph = {
    modules: [{
      name: "orders",
      className: "OrdersModule",
      file: "features/orders/orders.module.ts",
      line: 1,
      imports: [],
      exports: [],
      providers: [],
      controllers: [{
        className: "OrdersController",
        file: "features/orders/orders.controller.ts",
        importPath: "features/orders/orders.module",
        path: "/orders",
        scope: "request",
        deps: ["ORDERS"],
        routes: [],
      }],
      commands: [
        {
          className: "CreateOrder",
          name: "orders.create",
          file: "features/orders/orders.commands.ts",
          permission: "orders:approve",
          transaction: "required",
          idempotency: "required",
        },
        {
          className: "UpdateOrder",
          name: "orders.update",
          file: "features/orders/orders.commands.ts",
          permission: "orders:write",
          transaction: "required",
          idempotency: "required",
        },
        {
          className: "DeleteOrder",
          name: "orders.delete",
          file: "features/orders/orders.commands.ts",
          permission: "orders:write",
          transaction: "required",
          idempotency: "required",
        },
        {
          className: "ApproveOrder",
          name: "orders.approve",
          file: "features/orders/orders.commands.ts",
          permission: "orders:approve",
          transaction: "required",
          idempotency: "required",
        },
      ],
      queries: [],
    }],
    externalTokens: ["ORDERS"],
    diagnostics: [],
  };
  const sliceCode = generateSlicesRegistryFromGraph(sliceGraph, {
    rootDir: "/app/src",
    outDir: "/app/generated",
    catalog,
  });
  expect(sliceCode).toContain('import { ApproveOrder, CreateOrder, DeleteOrder, UpdateOrder } from "../src/features/orders/orders.commands";');
  expect(sliceCode).toContain("update: UpdateOrder");
  expect(sliceCode).toContain("remove: DeleteOrder");
  expect(sliceCode).toContain('export const GENERATED_SLICE_MODELS = ["orders"] as const;');
  expect(sliceCode).toContain('export const GENERATED_SLICE_TOKENS = { "orders": "orders" } as const;');
  expect(sliceCode).toContain('model: "order"');
  expect(sliceCode).toContain('searchFields: ["title", "note"]');
  expect(sliceCode).toContain('sortableFields: ["id", "tenantId", "title", "amount", "version", "active", "note", "state"]');
  expect(sliceCode).toContain('idField: "id"');
  expect(sliceCode).toContain("tenantScoped: true");
  expect(sliceCode).not.toMatch(/\bany\b/);

  const extendedGraph: ApplicationGraph = {
    modules: [
      ...sliceGraph.modules,
      {
        name: "members",
        className: "MembersModule",
        file: "features/members/members.module.ts",
        line: 1,
        imports: [],
        exports: [],
        providers: [],
        controllers: [{
          className: "MembersController",
          file: "features/members/members.module.ts",
          importPath: "features/members/members.module",
          path: "/members",
          scope: "request",
          deps: ["members.port"],
          routes: [],
        }],
        commands: [
          {
            className: "InviteMember",
            name: "members.invite",
            file: "features/members/members.commands.ts",
            permission: "members:manage",
            transaction: "required",
            idempotency: "required",
          },
          {
            className: "UpdateMemberRole",
            name: "members.update_role",
            file: "features/members/members.commands.ts",
            permission: "members:manage",
            transaction: "required",
            idempotency: "required",
          },
          {
            className: "RevokeMember",
            name: "members.revoke",
            file: "features/members/members.commands.ts",
            permission: "members:manage",
            transaction: "required",
            idempotency: "required",
          },
        ],
        queries: [],
      },
      {
        name: "checkout",
        className: "CheckoutModule",
        file: "features/checkout/checkout.module.ts",
        line: 1,
        imports: [],
        exports: [],
        providers: [],
        controllers: [{
          className: "CheckoutController",
          file: "features/checkout/checkout.module.ts",
          importPath: "features/checkout/checkout.module",
          path: "/checkout",
          scope: "request",
          deps: ["checkout.port"],
          routes: [],
        }],
        commands: [{
          className: "ExecuteCheckout",
          name: "checkout.execute",
          file: "features/checkout/checkout.commands.ts",
          permission: "checkout:execute",
          transaction: "required",
          idempotency: "required",
        }],
        queries: [],
      },
      {
        name: "reports",
        className: "ReportsModule",
        file: "features/reports/reports.module.ts",
        line: 1,
        imports: [],
        exports: [],
        providers: [],
        controllers: [{
          className: "ReportsController",
          importPath: "features/reports/reports.module",
          path: "/reports",
          file: "features/reports/reports.module.ts",
          scope: "request",
          deps: ["reports.port", "REQUEST_CONTEXT"],
          routes: [],
        }],
        commands: [
          {
            className: "EnqueueReportsJob",
            name: "reports.enqueue",
            file: "features/reports/reports.commands.ts",
            permission: "reports:run",
            transaction: "required",
            idempotency: "required",
          },
          {
            className: "AdvanceReportsJob",
            name: "reports.advance",
            file: "features/reports/reports.commands.ts",
            permission: "reports:run",
            transaction: "required",
            idempotency: "required",
          },
          {
            className: "CancelReportsJob",
            name: "reports.cancel",
            file: "features/reports/reports.commands.ts",
            permission: "reports:run",
            transaction: "required",
            idempotency: "required",
          },
          {
            className: "ReplayReportsJob",
            name: "reports.replay",
            file: "features/reports/reports.commands.ts",
            permission: "reports:run",
            transaction: "required",
            idempotency: "required",
          },
        ],
        jobs: [{
          className: "ReportsJobWorker",
          name: "reports.worker",
          serviceKey: "reports.worker",
          scope: "job",
        }],
        queries: [],
      },
    ],
    externalTokens: ["ORDERS", "members.port", "checkout.port", "reports.port"],
    diagnostics: [],
  };

  const extendedCode = generateSlicesRegistryFromGraph(extendedGraph, {
    rootDir: "/app/src",
    outDir: "/app/generated",
    catalog,
  });
  expect(extendedCode).toContain("createMembersSlicePort");
  expect(extendedCode).toContain('"members.port": createMembersSlicePort');
  expect(extendedCode).toContain("invite: InviteMember");
  expect(extendedCode).toContain("createTxCommandPort");
  expect(extendedCode).toContain('"checkout.port": createTxCommandPort');
  expect(extendedCode).toContain("command: ExecuteCheckout");
  expect(extendedCode).toContain("createJobSlicePort");
  expect(extendedCode).toContain('"reports.port": createJobSlicePort');
  expect(extendedCode).toContain('jobName: "reports.worker"');
  expect(extendedCode).toContain("enqueue: EnqueueReportsJob");
  expect(extendedCode).toContain("replay: ReplayReportsJob");
  expect(extendedCode).toContain('"reports": "reports.port"');
  expect(extendedCode).toContain('"members": "members.port"');
  expect(extendedCode).toContain('"checkout": "checkout.port"');
});

test("@Query() whole-object binding passes full req.query without emitting queryBindings for wrapper name", async () => {
  const root = await mkdtemp(join(tmpdir(), "compiler-whole-query-"));
  tempDirs.push(root);
  const srcDir = join(root, "src");
  await mkdir(srcDir, { recursive: true });
  await writeFile(join(srcDir, "search.module.ts"), `import { Controller, Get, Module, Query } from "@supacloud/app/core";

@Controller("/search")
export class SearchController {
  @Get("/all")
  queryAll(@Query() query: { q?: string; sortDir?: "asc" | "desc" }) {
    return query;
  }

  @Get("/single")
  querySingle(@Query("q") q?: string) {
    return q ?? "";
  }
}

@Module({
  name: "search",
  controllers: [SearchController],
})
export class SearchModule {}
`, "utf8");

  const graph = await analyzeProject(srcDir);
  const ctrl = graph.modules[0]?.controllers[0];
  const allRoute = ctrl?.routes.find((r) => r.handler === "queryAll");
  const singleRoute = ctrl?.routes.find((r) => r.handler === "querySingle");
  expect(allRoute?.queryBindings).toBeUndefined();
  expect(allRoute?.handlerParams).toEqual([{ name: "query", kind: "query" }]);
  expect(singleRoute?.queryBindings).toEqual(["q"]);

  const rendered = renderApplication(graph, { rootDir: srcDir, outDir: join(root, "generated") });
  expect(rendered.applicationCode).toContain("handler.call(ctrl, (req.query ?? {}))");
  expect(rendered.applicationCode).toContain('req.query?.["q"]');

  const openapiCode = renderOpenApi(graph, { rootDir: srcDir, outDir: join(root, "generated") });
  expect(openapiCode).toContain('"queryParams": []');
  expect(openapiCode).toContain('"queryParams": [\n      "q"\n    ]');
  expect(openapiCode).not.toContain('"queryParams": [\n      "query"\n    ]');
});
