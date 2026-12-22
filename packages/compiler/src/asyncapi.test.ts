import { expect, test } from "bun:test";
import { Type } from "typebox";
import { diffAsyncApiDocuments, formatAsyncApiDiff, renderAsyncApi } from "./asyncapi";
import { compileDataCatalog } from "./data-catalog";
import { routeReturnProvenanceKey } from "./route-schema-aot";
import type { ApplicationGraph } from "./types";

function makeGraph(includeEmailJob = true): ApplicationGraph {
  return {
    modules: [
      {
        name: "OrdersModule",
        className: "OrdersModule",
        file: "orders.module.ts",
        line: 1,
        imports: [],
        exports: [],
        providers: [],
        controllers: [],
        commands: [
          {
            className: "CreateOrderCommand",
            name: "orders.create",
            permission: "orders:write",
            transaction: "required",
            idempotency: "required",
          },
        ],
        jobs: includeEmailJob
          ? [
              {
                className: "SendReceiptJob",
                name: "orders.sendReceipt",
                serviceKey: "SendReceiptJob",
                scope: "job",
                mode: "task",
                idempotency: "required",
                maxAttempts: 5,
                timeoutSec: 30,
              },
            ]
          : [],
        queries: [],
      },
    ],
    externalTokens: [],
    diagnostics: [],
  };
}

test("renderAsyncApi emits PGMQ jobs, Durable Command channels, and Realtime CDC catalog channels", () => {
  const doc = renderAsyncApi(makeGraph(true), {
    title: "Shop AsyncAPI",
    version: "1.0.0",
    catalog: {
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
            { name: "total", column: "total", typeName: "Int", kind: "scalar", optional: false, array: false, id: false, unique: false, ignored: false },
          ],
        },
      ],
      enums: [],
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
    },
  });

  expect(doc.asyncapi).toBe("3.0.0");
  expect(Object.keys(doc.channels)).toEqual([
    "pgmq.OrdersModule.orders.sendReceipt",
    "command.OrdersModule.orders.create",
    "realtime.public.orders",
  ]);
  expect(doc.operations["consume_OrdersModule_orders.sendReceipt"]?.action).toBe("receive");
  expect(doc.operations["emit_OrdersModule_orders.create"]?.action).toBe("send");
  expect(doc.operations["subscribe_public_orders"]?.action).toBe("receive");
});

test("diffAsyncApiDocuments flags removed job channel/operation as breaking", () => {
  const base = renderAsyncApi(makeGraph(true));
  const next = renderAsyncApi(makeGraph(false));

  const diff = diffAsyncApiDocuments(base, next);
  expect(diff.ok).toBe(false);
  expect(diff.breaking.map((c) => c.code)).toContain("asyncapi-channel-removed");
  expect(diff.breaking.map((c) => c.code)).toContain("asyncapi-operation-removed");
  expect(formatAsyncApiDiff(diff)).toContain("[BREAKING]");
});

test("renderAsyncApi projects single & discriminated @Sse and @Ndjson channels, gates x-supacloud-aot on includeAotMetadata, and diffs removed SSE events as breaking", async () => {
  const catalog = await compileDataCatalog({
    source: [
      "datasource db {",
      '  provider = "postgresql"',
      '  url = env("DATABASE_URL")',
      "}",
      "model Order {",
      "  id        String   @id @db.Uuid",
      "  cents     Int",
      "  createdAt DateTime @db.Timestamptz",
      "}",
    ].join("\n"),
    schemaPath: "schema.zmodel",
    restExecution: "postrust",
    emitRestTypes: true,
  });

  const OrderChunkSchema = Type.Object(
    {
      id: Type.String({ format: "uuid" }),
      cents: Type.Integer({ minimum: 0 }),
      createdAt: Type.String({ format: "date-time" }),
    },
    { additionalProperties: false },
  );
  const HeartbeatSchema = Type.Object(
    { seq: Type.Integer({ minimum: 1 }) },
    { additionalProperties: false },
  );

  const ctrlMeta = {
    className: "OrdersStreamController",
    path: "/orders",
    file: "orders.controller.ts",
  };
  const discRoute = {
    method: "GET" as const,
    path: "/events",
    handler: "streamEvents",
    permission: "orders:read",
    sse: {
      orderCreated: "OrderChunkDto",
      manualPreview: "OrderChunkDto",
      heartbeat: "HeartbeatDto",
    },
    schemaKinds: { sse: "declared" as const },
  };
  const ndjsonRoute = {
    method: "GET" as const,
    path: "/ndjson",
    handler: "streamNdjson",
    ndjson: "OrderChunkDto",
    schemaKinds: { ndjson: "declared" as const },
  };
  const orderRowProv = {
    kind: "catalog-row" as const,
    modelName: "Order",
    keyDomain: "field" as const,
    fields: {
      id: { domain: "string" as const, array: false, nullable: false, optional: false },
      cents: { domain: "number" as const, array: false, nullable: false, optional: false },
      createdAt: { domain: "date" as const, array: false, nullable: false, optional: false },
    },
  };

  const makeStreamGraph = (includeHeartbeat: boolean): ApplicationGraph => ({
    modules: [
      {
        name: "orders",
        className: "OrdersModule",
        file: "orders.module.ts",
        line: 1,
        imports: [],
        exports: [],
        providers: [],
        commands: [],
        queries: [],
        controllers: [
          {
            ...ctrlMeta,
            scope: "application",
            deps: [],
            importPath: "./orders.controller",
            schemaImports: { OrderChunkDto: "./contracts", HeartbeatDto: "./contracts" },
            routes: [
              {
                ...discRoute,
                sse: includeHeartbeat
                  ? discRoute.sse
                  : { orderCreated: "OrderChunkDto", manualPreview: "OrderChunkDto" },
              },
              ndjsonRoute,
            ],
          },
        ],
      },
    ],
    externalTokens: [],
    routeSchemas: {
      "./contracts:OrderChunkDto": { ...OrderChunkSchema },
      "./contracts:HeartbeatDto": { ...HeartbeatSchema },
    },
    routeReturnProvenance: {
      [routeReturnProvenanceKey(ctrlMeta, discRoute)]: {
        kind: "sse-events",
        events: { orderCreated: orderRowProv },
      },
      [routeReturnProvenanceKey(ctrlMeta, ndjsonRoute)]: orderRowProv,
    },
  });

  const defaultDoc = renderAsyncApi(makeStreamGraph(true), { catalog });
  const sseChannel = defaultDoc.channels["sse.orders.OrdersStreamController.streamEvents"];
  const ndjsonChannel = defaultDoc.channels["ndjson.orders.OrdersStreamController.streamNdjson"];
  expect(sseChannel?.address).toBe("/orders/events");
  expect(Object.keys(sseChannel?.messages ?? {})).toEqual([
    "heartbeat",
    "manualPreview",
    "orderCreated",
    "__error",
  ]);
  // Default omits x-supacloud-aot so public AsyncAPI specs do not leak internal AOT metadata
  expect(sseChannel?.messages["orderCreated"]?.["x-supacloud-aot"]).toBeUndefined();
  expect(ndjsonChannel?.address).toBe("/orders/ndjson");
  expect(ndjsonChannel?.messages["OrderChunkDto"]?.contentType).toBe("application/x-ndjson");

  // With includeAotMetadata: true, per-event trustMode is projected accurately
  const aotDoc = renderAsyncApi(makeStreamGraph(true), { catalog, includeAotMetadata: true });
  const aotSse = aotDoc.channels["sse.orders.OrdersStreamController.streamEvents"];
  expect(aotSse?.messages["orderCreated"]?.["x-supacloud-aot"]).toMatchObject({
    trustMode: "catalog-auto-trusted",
    proofSelector: "sse.orderCreated",
    schemaSymbol: "OrderChunkDto",
    staticValidator: true,
    staticSerializer: true,
    promotedFieldCount: 3,
    dateConvertedPaths: ["/createdAt"],
  });
  expect(aotSse?.messages["manualPreview"]?.["x-supacloud-aot"]).toMatchObject({
    trustMode: "strict",
    proofSelector: "sse.manualPreview",
    promotedFieldCount: 0,
  });
  expect(aotSse?.messages["heartbeat"]?.["x-supacloud-aot"]?.trustMode).toBe("strict");

  const aotNdjson = aotDoc.channels["ndjson.orders.OrdersStreamController.streamNdjson"];
  expect(aotNdjson?.messages["OrderChunkDto"]?.["x-supacloud-aot"]).toMatchObject({
    trustMode: "catalog-auto-trusted",
    proofSelector: "ndjson",
    promotedFieldCount: 3,
  });

  // Dropping an SSE event from discriminated map is caught as breaking asyncapi-message-removed
  const droppedHeartbeatDoc = renderAsyncApi(makeStreamGraph(false), { catalog });
  const diff = diffAsyncApiDocuments(defaultDoc, droppedHeartbeatDoc);
  expect(diff.ok).toBe(false);
  expect(diff.breaking).toContainEqual(
    expect.objectContaining({
      code: "asyncapi-message-removed",
      path: "channels.sse.orders.OrdersStreamController.streamEvents.messages.heartbeat",
    }),
  );
});
