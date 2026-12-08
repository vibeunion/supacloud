import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkProject,
  compileDataCatalog,
  compileProject,
  generateEnvModule,
  generateFeatureManifestFromGraph,
  generateModelSchemasFromCatalog,
  generateTypedCommandTxFromCatalog,
  loadSupacloudConfig,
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
  expect(envCode).toContain("readonly OPTIONAL_TAG?: string;");
  expect(envCode).toContain("export function readEnv(");
  expect(envCode).toContain("export const env: GeneratedEnv = {");
  expect(envCode).not.toMatch(/\bany\b/);
});

test("generateFeatureManifestFromGraph summarizes module routes, commands, queries, and tags", () => {
  const graph: ApplicationGraph = {
    modules: [{
      name: "orders",
      file: "src/features/orders/orders.module.ts",
      line: 1,
      tags: ["type:feature"],
      imports: [],
      exports: [],
      providers: [],
      controllers: [{
        className: "OrdersController",
        file: "src/features/orders/orders.controller.ts",
        line: 1,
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
        file: "src/features/orders/orders.commands.ts",
        line: 1,
      }],
      queries: [{
        className: "ListOrdersQuery",
        name: "orders.list",
        permission: "orders:read",
        tenantScope: "required",
        file: "src/features/orders/orders.queries.ts",
        line: 1,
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
  await symlink(join(repo, "packages/cli/node_modules/effect"), join(nodeModules, "effect"));
  await symlink(join(repo, "packages/cli/node_modules/elysia"), join(nodeModules, "elysia"));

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

  await writeFile(join(srcDir, "orders.module.ts"), `import { Effect } from "effect";
import {
  Controller, Get, Module, Post, Param,
  STANDARD_GOVERNANCE_ERRORS, withStandardErrors,
  type StandardGovernanceError,
} from "@supacloud/app/core";
import { t } from "elysia";

const IdParams = t.Object({ id: t.String() });
const OrderOut = t.Object({ id: t.String() });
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

  const checkOk = await checkProject({
    rootDir: srcDir,
    outDir,
    strict: true,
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
});
