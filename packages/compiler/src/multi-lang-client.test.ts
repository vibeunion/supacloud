import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataCatalogDocument } from "./data-catalog";
import { generateMultiLangClient } from "./multi-lang-client";
import type { OpenApiDocument } from "./openapi-tools";

const sampleCatalog: DataCatalogDocument = {
  version: 1,
  schemaOwner: "zenstack",
  database: "postgresql",
  schemaPath: "prisma/schema.zmodel",
  schemaHash: "a".repeat(64),
  authType: "User",
  authClaims: ["sub"],
  models: [
    {
      name: "Order",
      schema: "public",
      table: "orders",
      ignored: false,
      identity: "field",
      fields: [
        { name: "id", column: "id", typeName: "String", kind: "scalar", optional: false, array: false, id: true, unique: true, ignored: false },
        { name: "amount", column: "amount", typeName: "Int", kind: "scalar", optional: false, array: false, id: false, unique: false, ignored: false },
        { name: "status", column: "status", typeName: "OrderStatus", kind: "enum", optional: false, array: false, id: false, unique: false, ignored: false },
        { name: "note", column: "note", typeName: "String", kind: "scalar", optional: true, array: false, id: false, unique: false, ignored: false },
      ],
    },
  ],
  enums: [
    {
      name: "OrderStatus",
      values: [
        { name: "PENDING", value: "PENDING" },
        { name: "PAID", value: "PAID" },
      ],
    },
  ],
  authorization: {
    identity: "gotrue-jwt",
    roles: ["anon", "authenticated", "service_role"],
    clusterLoginRolesUnchanged: ["supabase_auth_admin", "supabase_admin"],
    enforcement: "postgresql-grant-and-rls",
    modelPolicyAdapter: "zenstack",
    binding: "verified-jwt-role-then-postgres",
    isolation: "one-database-per-project",
    emittedGrant: true,
    emittedRowPolicy: true,
  },
  rest: {
    schemaOwner: "zenstack",
    executionIsSchemaOwner: false,
    contract: "postgrest-compatible",
    execution: "postrust",
    servesPublicRest: true,
    generatedFromCatalog: true,
    openApi: "not-emitted",
  },
  graphql: {
    schemaOwner: "zenstack",
    publicPath: "/graphql/v1",
    rewritePath: "/v1/graphql",
    acceptProfile: null,
    contentProfile: null,
    dialect: "postrust-hasura",
    generatedFromCatalog: true,
    clientDefault: "/graphql/v1",
    postrustHasuraDialect: "public-contract",
  },
  policyRls: { status: "projected", reading: "row-policies-emitted", role: "authenticated", statementCount: 1, hash: "b".repeat(64), reason: null },
  gaps: [],
};

const sampleOpenApi: OpenApiDocument = {
  openapi: "3.1.0",
  info: { title: "Shop API", version: "1.0.0" },
  components: {
    schemas: {
      CreateOrderInput: {
        type: "object",
        required: ["amount"],
        properties: {
          amount: { type: "integer" },
          note: { type: "string" },
        },
      },
      CreateOrderReceipt: {
        type: "object",
        required: ["orderId"],
        properties: {
          orderId: { type: "string" },
        },
      },
    },
  },
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        summary: "Create durable order",
        "x-supacloud-command": "orders.create",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateOrderInput" },
            },
          },
        },
        responses: {
          "200": {
            description: "Created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateOrderReceipt" },
              },
            },
          },
        },
      },
    },
  },
};

test("generateMultiLangClient emits strongly-typed Python, Go, and Flutter/Dart DTO clients and passes py_compile", async () => {
  const py = generateMultiLangClient({ language: "python", catalog: sampleCatalog, openapi: sampleOpenApi });
  expect(py.filename).toBe("supacloud_client.py");
  expect(py.content).toContain("class OrderStatus(str, Enum):");
  expect(py.content).toContain("class CreateOrderInput:");
  expect(py.content).toContain("def create_order(self, body: CreateOrderInput, *, idempotency_key: str) -> CreateOrderReceipt:");
  expect(py.summary).toEqual({ models: 1, enums: 1, endpoints: 1 });

  const go = generateMultiLangClient({ language: "go", catalog: sampleCatalog, openapi: sampleOpenApi });
  expect(go.filename).toBe("supacloud_client.go");
  expect(go.content).toContain("type CreateOrderInput struct {");
  expect(go.content).toContain("func (c *Client) CreateOrder(ctx context.Context, body CreateOrderInput, idempotencyKey string) (CreateOrderReceipt, error)");

  const dart = generateMultiLangClient({ language: "dart", catalog: sampleCatalog, openapi: sampleOpenApi });
  expect(dart.filename).toBe("supacloud_client.dart");
  expect(dart.content).toContain("class CreateOrderInput {");
  expect(dart.content).toContain("Future<CreateOrderReceipt> createOrder({required CreateOrderInput body, required String idempotencyKey})");

  // Compile generated Python with system python3 when available.
  const dir = await mkdtemp(join(tmpdir(), "supacloud-py-sdk-"));
  try {
    const pyPath = join(dir, py.filename);
    await writeFile(pyPath, py.content, "utf8");
    const check = Bun.spawnSync(["python3", "-m", "py_compile", pyPath], { stdout: "pipe", stderr: "pipe" });
    if (check.exitCode !== 127) {
      expect(check.exitCode).toBe(0);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
