import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SPAN_MAP_KIND,
  SupaCloudContentMapperSession,
  compileSupaCloudMappedArtifact,
  createSupaCloudContentLoaderPlugin,
  type ContentMapperInitializeResult,
  type ContentMapperOpenProjectResult,
  type ContentMapperTransformResult,
} from "./content-mapper";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const SAMPLE_ZMODEL = [
  "datasource db {",
  '  provider = "postgresql"',
  "}",
  "",
  "type Principal {",
  "  id String",
  "  tenantId String",
  "  @@auth()",
  "}",
  "",
  "enum OrderStatus {",
  "  draft",
  "  paid",
  "}",
  "",
  "model OrderRecord {",
  "  id String @id",
  '  tenantId String @map("tenant_id")',
  "  status OrderStatus",
  '  totalCents Int @map("total_cents")',
  "  note String?",
  "  @@index([tenantId])",
  '  @@map("orders")',
  '  @@allow("read", auth() != null && tenantId == auth().tenantId)',
  "}",
  "",
].join("\n");

const SAMPLE_GRAPHQL_SCHEMA = [
  "enum OrderStatus {",
  "  draft",
  "  paid",
  "}",
  "",
  "type Order {",
  "  id: ID!",
  "  status: OrderStatus!",
  "  totalCents: Int!",
  "  note: String",
  "}",
  "",
  "type Query {",
  "  orderById(id: ID!): Order",
  "  orders(limit: Int = 20): [Order!]!",
  "}",
  "",
  "type Mutation {",
  "  deleteOrder(id: ID!): Boolean!",
  "}",
  "",
].join("\n");

function assertValidVerbatimMappings(virtualText: string, originalText: string, mappings: ContentMapperTransformResult["mappings"]): void {
  let prevVirtualEnd = 0;
  for (const seg of mappings) {
    const [vStart, vLen, oStart, oLen, kind] = seg;
    expect(kind).toBe(SPAN_MAP_KIND.Verbatim);
    expect(vStart).toBeGreaterThanOrEqual(prevVirtualEnd);
    expect(vLen).toBeGreaterThan(0);
    expect(vLen).toBe(oLen);
    expect(virtualText.slice(vStart, vStart + vLen)).toBe(originalText.slice(oStart, oStart + oLen));
    prevVirtualEnd = vStart + vLen;
  }
}

describe("SupaCloudContentMapperSession JSON-RPC protocol & offline parity", () => {
  test("validates offline-only options, maps .zmodel / .graphql / .read.sql with verbatim spans, and enforces zero runtime drift", async () => {
    const root = await makeTempDir("supacloud-cm-unit-");
    const zmodelFile = join(root, "schema.zmodel");
    const gqlSchemaFile = join(root, "graphql", "schema.graphql");
    const gqlQueryFile = join(root, "src", "get-order.graphql");
    const sqlQueryFile = join(root, "src", "active-orders.read.sql");
    const tsconfigFile = join(root, "tsconfig.json");

    await mkdir(join(root, "graphql"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(zmodelFile, SAMPLE_ZMODEL, "utf8");
    await writeFile(gqlSchemaFile, SAMPLE_GRAPHQL_SCHEMA, "utf8");

    const gqlQuery = [
      "query GetOrder($id: ID!) {",
      "  orderById(id: $id) {",
      "    id",
      "    status",
      "    totalCents",
      "    note",
      "  }",
      "}",
      "",
    ].join("\n");
    await writeFile(gqlQueryFile, gqlQuery, "utf8");

    const sqlQuery = [
      "SELECT o.id, o.status, o.total_cents, o.note",
      "FROM public.orders AS o",
      "WHERE o.tenant_id = :tenantId::uuid AND o.total_cents >= :minTotal::int",
      "",
    ].join("\n");
    await writeFile(sqlQueryFile, sqlQuery, "utf8");
    await writeFile(tsconfigFile, '{"compilerOptions":{"strict":true}}', "utf8");

    const session = new SupaCloudContentMapperSession();

    const initRes = await session.handleMessage({
      id: 1,
      method: "initialize",
      params: { positionEncodings: ["utf-8", "utf-16"] },
    });
    const initPayload = initRes?.result as ContentMapperInitializeResult;
    expect(initPayload).toEqual({
      positionEncoding: "utf-16",
      diagnosticSource: "supacloud",
    });

    // Rejects remote database DSN or remote GraphQL URL in contentMappers options
    const badOpenRes = await session.handleMessage({
      id: 2,
      method: "openProject",
      params: {
        configFileName: tsconfigFile,
        projectHandle: "p-bad",
        options: { graphqlSchema: "https://remote.example/graphql" },
        compilerOptions: {},
      },
    });
    const badOpenPayload = badOpenRes?.result as ContentMapperOpenProjectResult;
    expect(badOpenPayload.optionDiagnostics?.some((d) => d.code === 4003)).toBe(true);

    const openRes = await session.handleMessage({
      id: 3,
      method: "openProject",
      params: {
        configFileName: tsconfigFile,
        projectHandle: "p-main",
        options: { graphqlSchema: "graphql/schema.graphql" },
        compilerOptions: {},
      },
    });
    const openPayload = openRes?.result as ContentMapperOpenProjectResult;
    expect(openPayload.configIdentity.length).toBeGreaterThan(10);
    expect(openPayload.watchedFiles).toContain(zmodelFile);
    expect(openPayload.watchedFiles).toContain(gqlSchemaFile);

    // 1. Transform .zmodel
    const zmodelRes = await session.handleMessage({
      id: 4,
      method: "transform",
      params: {
        fileName: zmodelFile,
        content: SAMPLE_ZMODEL,
        projectHandle: "p-main",
      },
    });
    const zmodelMapped = zmodelRes?.result as ContentMapperTransformResult;
    expect(zmodelMapped.extension).toBe(".ts");
    expect(zmodelMapped.diagnostics).toEqual([]);
    expect(zmodelMapped.text).toContain('export type OrderStatus = "draft" | "paid";');
    expect(zmodelMapped.text).toContain("export interface OrderRecord {");
    assertValidVerbatimMappings(zmodelMapped.text, SAMPLE_ZMODEL, zmodelMapped.mappings);

    // 2. Transform .graphql + verify runtime parity
    const gqlRes = await session.handleMessage({
      id: 5,
      method: "transform",
      params: {
        fileName: gqlQueryFile,
        content: gqlQuery,
        projectHandle: "p-main",
      },
    });
    const gqlMapped = gqlRes?.result as ContentMapperTransformResult;
    expect(gqlMapped.diagnostics).toEqual([]);
    expect(gqlMapped.text).toContain("export interface GetOrderVariables");
    expect(gqlMapped.text).toContain("readonly id: string;");
    expect(gqlMapped.text).toContain("export interface GetOrderData");
    assertValidVerbatimMappings(gqlMapped.text, gqlQuery, gqlMapped.mappings);

    const gqlArtifact = await compileSupaCloudMappedArtifact({
      fileName: gqlQueryFile,
      content: gqlQuery,
      projectRoot: root,
      options: { graphqlSchema: "graphql/schema.graphql" },
    });
    const gqlRuntimeMod = await import(
      `data:text/javascript;base64,${Buffer.from(gqlArtifact.runtimeJavaScript, "utf8").toString("base64")}`
    );
    expect(gqlRuntimeMod.GetOrder.kind).toBe("supacloud.graphql.operation");
    expect(gqlRuntimeMod.GetOrder.name).toBe("GetOrder");
    expect(gqlRuntimeMod.default).toBe(gqlRuntimeMod.GetOrder);
    expect(gqlMapped.text).toContain(gqlRuntimeMod.GetOrder.sha256);

    // GraphQL governance: reject mutation by default
    const forbiddenMutation = "mutation BadDelete($id: ID!) { deleteOrder(id: $id) }\n";
    const mutRes = await session.handleMessage({
      id: 6,
      method: "transform",
      params: {
        fileName: gqlQueryFile,
        content: forbiddenMutation,
        projectHandle: "p-main",
      },
    });
    expect((mutRes?.result as ContentMapperTransformResult).diagnostics.some((d) => d.code === 4202)).toBe(true);

    // 3. Transform .read.sql + verify runtime parity & typo detection
    const sqlRes = await session.handleMessage({
      id: 7,
      method: "transform",
      params: {
        fileName: sqlQueryFile,
        content: sqlQuery,
        projectHandle: "p-main",
      },
    });
    const sqlMapped = sqlRes?.result as ContentMapperTransformResult;
    expect(sqlMapped.diagnostics).toEqual([]);
    expect(sqlMapped.text).toContain("readonly tenantId: string;");
    expect(sqlMapped.text).toContain("readonly minTotal: number;");
    expect(sqlMapped.text).toContain('readonly status: "draft" | "paid";');
    expect(sqlMapped.text).toContain("readonly total_cents: number;");
    expect(sqlMapped.text).toContain("readonly note: string | null;");
    assertValidVerbatimMappings(sqlMapped.text, sqlQuery, sqlMapped.mappings);

    const loaderPlugin = createSupaCloudContentLoaderPlugin({ projectRoot: root });
    let loadedSqlJs = "";
    loaderPlugin.setup({
      onLoad(_opts, cb) {
        void cb({ path: sqlQueryFile }).then((out) => {
          loadedSqlJs = out.contents;
        });
      },
    });
    await Bun.sleep(25);
    const sqlRuntimeMod = await import(
      `data:text/javascript;base64,${Buffer.from(loadedSqlJs, "utf8").toString("base64")}`
    );
    expect(sqlRuntimeMod.query.kind).toBe("supacloud.sql.read");
    expect(sqlRuntimeMod.query.paramNames).toEqual(["tenantId", "minTotal"]);
    expect(sqlRuntimeMod.query.columns).toEqual(["id", "status", "total_cents", "note"]);
    expect(sqlMapped.text).toContain(sqlRuntimeMod.query.sha256);

    // Bad SQL column -> surfaces exact 4103 diagnostic
    const badSql = "SELECT o.non_existent_col FROM public.orders AS o\n";
    const badSqlRes = await session.handleMessage({
      id: 8,
      method: "transform",
      params: {
        fileName: sqlQueryFile,
        content: badSql,
        projectHandle: "p-main",
      },
    });
    const badSqlDiags = (badSqlRes?.result as ContentMapperTransformResult).diagnostics;
    expect(badSqlDiags.some((d) => d.code === 4103)).toBe(true);

    // Close project returns exact null per contentmapper.schema.json
    const closeRes = await session.handleMessage({
      id: 9,
      method: "closeProject",
      params: { projectHandle: "p-main" },
    });
    expect(closeRes?.result).toBeNull();
  });

  test("end-to-end TypeScript 7.1.2 tsc --noEmit --runExternalCode integration type-checks .zmodel, .graphql, and .read.sql imports", async () => {
    const compilerPkgDir = resolve(import.meta.dir, "..");
    const tscBin = resolve(compilerPkgDir, "node_modules", ".bin", "tsc");
    const root = await makeTempDir("supacloud-cm-tsc-e2e-");

    await mkdir(join(root, "node_modules", "@supacloud"), { recursive: true });
    await mkdir(join(root, "graphql"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await symlink(compilerPkgDir, join(root, "node_modules", "@supacloud", "compiler"));

    await writeFile(join(root, "schema.zmodel"), SAMPLE_ZMODEL, "utf8");
    await writeFile(join(root, "graphql", "schema.graphql"), SAMPLE_GRAPHQL_SCHEMA, "utf8");
    await writeFile(
      join(root, "src", "get-order.graphql"),
      "query GetOrder($id: ID!) { orderById(id: $id) { id status totalCents } }\n",
      "utf8",
    );
    await writeFile(
      join(root, "src", "orders.read.sql"),
      "SELECT o.id, o.total_cents FROM public.orders AS o WHERE o.tenant_id = :tenantId::uuid\n",
      "utf8",
    );
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
          contentMappers: [
            {
              package: "@supacloud/compiler",
              options: {
                graphqlSchema: "graphql/schema.graphql",
              },
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      join(root, "src", "consumer.ts"),
      [
        'import catalogMeta, { type OrderRecord, type OrderStatus } from "../schema.zmodel";',
        'import GetOrder, { type GetOrderData, type GetOrderVariables } from "./get-order.graphql";',
        'import ordersQuery, { type SqlParams, type SqlRow } from "./orders.read.sql";',
        "",
        'export const statusCheck: OrderStatus = "paid";',
        "export const tableCheck: string = catalogMeta.models[0].table;",
        "export const gqlVars: GetOrderVariables = { id: \"ord_1\" };",
        "export function readTotal(data: GetOrderData, row: SqlRow, record: OrderRecord): number {",
        "  return (data.orderById?.totalCents ?? 0) + row.total_cents + record.totalCents;",
        "}",
        "export const sqlVars: SqlParams = { tenantId: \"00000000-0000-0000-0000-000000000000\" };",
        "export const hashes = [catalogMeta.schemaHash, GetOrder.sha256, ordersQuery.sha256] as const;",
        "",
      ].join("\n"),
      "utf8",
    );

    const passProc = Bun.spawn([tscBin, "-p", join(root, "tsconfig.json"), "--noEmit", "--runExternalCode"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [passCode, passOut, passErr] = await Promise.all([
      passProc.exited,
      new Response(passProc.stdout).text(),
      new Response(passProc.stderr).text(),
    ]);
    expect({ passCode, passOut, passErr }).toEqual({ passCode: 0, passOut: "", passErr: "" });

    // Negative check: assigning number to UUID string param in .read.sql must fail vanilla tsc!
    await writeFile(
      join(root, "src", "consumer.ts"),
      [
        'import { type SqlParams } from "./orders.read.sql";',
        "export const broken: SqlParams = { tenantId: 12345 };",
        "",
      ].join("\n"),
      "utf8",
    );
    const failProc = Bun.spawn([tscBin, "-p", join(root, "tsconfig.json"), "--noEmit", "--runExternalCode"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [failCode, failOut] = await Promise.all([
      failProc.exited,
      new Response(failProc.stdout).text(),
    ]);
    expect(failCode).not.toBe(0);
    expect(failOut).toContain("TS2322");
  });
});
