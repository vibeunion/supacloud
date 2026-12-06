import { expect, test } from "bun:test";
import type { AsyncApiDocument } from "./asyncapi";
import { diffProjectContracts, formatContractDiffReport } from "./contract-diff";

const baseOpenApi = {
  openapi: "3.1.0",
  info: { title: "Shop API", version: "1.0.0" },
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        responses: { "200": { description: "OK" } },
      },
    },
  },
};

const baseAsyncApi: AsyncApiDocument = {
  asyncapi: "3.0.0",
  info: { title: "Shop Events", version: "1.0.0" },
  channels: {
    ordersCreated: {
      address: "commands/orders/create",
      messages: {
        OrderCreated: {
          name: "OrderCreated",
          contentType: "application/json",
          payload: {
            type: "object",
            properties: {
              orderId: { type: "string" },
              totalCents: { type: "integer" },
            },
          },
        },
      },
    },
  },
  operations: {
    onOrderCreated: {
      action: "send",
      channel: { $ref: "#/channels/ordersCreated" },
      messages: [{ $ref: "#/channels/ordersCreated/messages/OrderCreated" }],
    },
  },
};

test("diffProjectContracts allows additive non-breaking changes across OpenAPI and AsyncAPI", () => {
  const nextOpenApi = {
    ...baseOpenApi,
    paths: {
      ...baseOpenApi.paths,
      "/health": {
        get: {
          operationId: "health",
          responses: { "200": { description: "OK" } },
        },
      },
    },
  };
  const nextAsyncApi: AsyncApiDocument = {
    ...baseAsyncApi,
    channels: {
      ...baseAsyncApi.channels,
      ordersPaid: {
        address: "commands/orders/pay",
        messages: {
          OrderPaid: {
            name: "OrderPaid",
            contentType: "application/json",
            payload: { type: "object", properties: { orderId: { type: "string" } } },
          },
        },
      },
    },
  };

  const report = diffProjectContracts({
    baselineOpenApi: baseOpenApi,
    currentOpenApi: nextOpenApi,
    baselineAsyncApi: baseAsyncApi,
    currentAsyncApi: nextAsyncApi,
  });
  expect(report.ok).toBe(true);
  expect(report.breakingCount).toBe(0);
  expect(report.nonBreakingCount).toBeGreaterThanOrEqual(2);
  expect(formatContractDiffReport(report)).toContain("passed");
});

test("diffProjectContracts flags breaking removals in OpenAPI and AsyncAPI payloads", () => {
  const brokenOpenApi = {
    ...baseOpenApi,
    paths: {},
  };
  const brokenAsyncApi: AsyncApiDocument = {
    ...baseAsyncApi,
    channels: {
      ordersCreated: {
        address: "commands/orders/create",
        messages: {
          OrderCreated: {
            name: "OrderCreated",
            contentType: "application/json",
            payload: {
              type: "object",
              properties: { orderId: { type: "string" } },
            },
          },
        },
      },
    },
  };

  const report = diffProjectContracts({
    baselineOpenApi: baseOpenApi,
    currentOpenApi: brokenOpenApi,
    baselineAsyncApi: baseAsyncApi,
    currentAsyncApi: brokenAsyncApi,
  });
  expect(report.ok).toBe(false);
  expect(report.recommendedBump).toBe("major");
  expect(report.breakingCount).toBe(2);
  expect(report.breaking.map((b) => b.surface).sort()).toEqual(["asyncapi", "openapi"]);
  expect(formatContractDiffReport(report)).toContain("BLOCKED");
});

test("diffProjectContracts enforces 5D SemVer gates across Data Catalog Schema, RLS policies, and GraphQL SDL", () => {
  const baseCatalog = {
    version: 1 as const,
    schemaOwner: "zenstack" as const,
    database: "postgresql" as const,
    schemaPath: "prisma/schema.zmodel",
    schemaHash: "a".repeat(64),
    authType: "User",
    authClaims: ["sub"],
    enums: [{ name: "OrderStatus", values: [{ name: "OPEN", value: "OPEN" }, { name: "PAID", value: "PAID" }] }],
    models: [
      {
        name: "Order",
        schema: "public",
        table: "orders",
        ignored: false,
        identity: "field" as const,
        fields: [
          { name: "id", column: "id", typeName: "String", kind: "scalar" as const, optional: false, array: false, id: true, unique: true, ignored: false },
          { name: "note", column: "note", typeName: "String", kind: "scalar" as const, optional: true, array: false, id: false, unique: false, ignored: false },
        ],
      },
    ],
    authorization: {
      identity: "gotrue-jwt" as const,
      roles: ["anon", "authenticated", "service_role"] as ["anon", "authenticated", "service_role"],
      clusterLoginRolesUnchanged: ["supabase_auth_admin", "supabase_admin"] as ["supabase_auth_admin", "supabase_admin"],
      enforcement: "postgresql-grant-and-rls" as const,
      modelPolicyAdapter: "zenstack" as const,
      binding: "verified-jwt-role-then-postgres" as const,
      isolation: "one-database-per-project" as const,
      emittedGrant: true,
      emittedRowPolicy: true,
    },
    rest: {
      schemaOwner: "zenstack" as const,
      executionIsSchemaOwner: false as const,
      contract: "postgrest-compatible" as const,
      execution: "postrust" as const,
      servesPublicRest: true as const,
      generatedFromCatalog: true,
      openApi: "not-emitted" as const,
    },
    graphql: {
      schemaOwner: "zenstack" as const,
      publicPath: "/graphql/v1" as const,
      rewritePath: "/v1/graphql" as const,
      acceptProfile: null,
      contentProfile: null,
      dialect: "postrust-hasura" as const,
      generatedFromCatalog: true,
      clientDefault: "/graphql/v1" as const,
      postrustHasuraDialect: "public-contract" as const,
    },
    policyRls: {
      status: "projected" as const,
      reading: "row-policies-emitted" as const,
      role: "authenticated" as const,
      statementCount: 1,
      hash: "b".repeat(64),
      reason: null,
    },
    gaps: [],
  };

  const brokenCatalog = {
    ...baseCatalog,
    enums: [{ name: "OrderStatus", values: [{ name: "OPEN", value: "OPEN" }] }],
    models: [
      {
        ...baseCatalog.models[0]!,
        fields: [
          baseCatalog.models[0]!.fields[0]!,
          { ...baseCatalog.models[0]!.fields[1]!, optional: false },
        ],
      },
    ],
  };

  const brokenReport = diffProjectContracts({
    baselineCatalog: baseCatalog,
    currentCatalog: brokenCatalog,
    baselineRls: [
      { table: "public.orders", name: "orders_owner_read", roles: ["authenticated"], usingExpr: "auth.uid() = owner_id", rlsEnabled: true },
    ],
    currentRls: [
      { table: "public.orders", name: "orders_owner_read", roles: ["authenticated", "anon"], usingExpr: "(true)", rlsEnabled: true },
    ],
    baselineGraphqlSdl: `type Order { id: ID! total: Int! } type Query { orders: [Order!]! }`,
    currentGraphqlSdl: `type Order { id: ID! } type Query { orders: [Order!]! }`,
  });

  expect(brokenReport.ok).toBe(false);
  expect(brokenReport.recommendedBump).toBe("major");
  expect(brokenReport.breaking.map((b) => b.code)).toContain("SCHEMA_FIELD_MADE_REQUIRED");
  expect(brokenReport.breaking.map((b) => b.code)).toContain("SCHEMA_ENUM_VALUE_REMOVED");
  expect(brokenReport.breaking.map((b) => b.code)).toContain("RLS_PREDICATE_WEAKENED_TRUE");
  expect(brokenReport.breaking.map((b) => b.code)).toContain("RLS_ROLE_BROADENED");
  expect(brokenReport.breaking.map((b) => b.code)).toContain("field-removed");

  const emptyReport = diffProjectContracts({});
  expect(emptyReport.ok).toBe(true);
  expect(emptyReport.recommendedBump).toBe("none");

  const additiveReport = diffProjectContracts({
    baselineGraphqlSdl: `type Order { id: ID! } type Query { orders: [Order!]! }`,
    currentGraphqlSdl: `type Order { id: ID! note: String } type Query { orders: [Order!]! }`,
  });
  expect(additiveReport.ok).toBe(true);
  expect(additiveReport.recommendedBump).toBe("minor");
});
