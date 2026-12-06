import { expect, test } from "bun:test";
import type { DataCatalogDocument } from "./data-catalog";
import { generateMultiLangClient } from "./multi-lang-client";
import type { OpenApiDocument } from "./openapi-tools";

const sampleCatalog: DataCatalogDocument = {
  version: 1,
  schemaHash: "a".repeat(64),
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
  rest: { surface: "postrust", schemas: ["public"], roles: ["anon", "authenticated", "service_role"] },
  graphql: {
    enabled: false,
    path: "/graphql/v1",
    rewritePath: "/v1/graphql",
    dialect: "postrust-hasura",
    readOnly: true,
    writes: "durable-command-or-postrust-rest",
    subscriptions: "realtime-websocket",
    role: "authenticated",
    schemaHash: null,
    operationCount: 0,
  },
  policyRls: { status: "projected", reading: "row-policies-emitted", role: "authenticated", statementCount: 1, hash: "b".repeat(64), reason: null },
  gaps: [],
};

const sampleOpenApi: OpenApiDocument = {
  openapi: "3.1.0",
  info: { title: "Shop API", version: "1.0.0" },
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        summary: "Create durable order",
        "x-supacloud-command": "orders.create",
        requestBody: { required: true },
      },
    },
  },
};

test("generateMultiLangClient emits Python, Go, and Flutter/Dart typed clients", () => {
  const py = generateMultiLangClient({ language: "python", catalog: sampleCatalog, openapi: sampleOpenApi });
  expect(py.filename).toBe("supacloud_client.py");
  expect(py.content).toContain("class OrderStatus(str, Enum):");
  expect(py.content).toContain("class Order:");
  expect(py.content).toContain("def create_order(self, body: dict[str, Any], *, idempotency_key: str) -> Any:");
  expect(py.summary).toEqual({ models: 1, enums: 1, endpoints: 1 });

  const go = generateMultiLangClient({ language: "go", catalog: sampleCatalog, openapi: sampleOpenApi });
  expect(go.filename).toBe("supacloud_client.go");
  expect(go.content).toContain("type Order struct {");
  expect(go.content).toContain('Note *string `json:"note,omitempty"`');
  expect(go.content).toContain("func (c *Client) CreateOrder(ctx context.Context, body any, idempotencyKey string)");

  const dart = generateMultiLangClient({ language: "dart", catalog: sampleCatalog, openapi: sampleOpenApi });
  expect(dart.filename).toBe("supacloud_client.dart");
  expect(dart.content).toContain("class Order {");
  expect(dart.content).toContain("factory Order.fromJson(Map<String, dynamic> json)");
  expect(dart.content).toContain("Future<dynamic> createOrder({required Map<String, dynamic> body, required String idempotencyKey})");
});
