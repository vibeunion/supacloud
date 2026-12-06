import { expect, test } from "bun:test";
import { diffAsyncApiDocuments, formatAsyncApiDiff, renderAsyncApi } from "./asyncapi";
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
