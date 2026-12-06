import { expect, test } from "bun:test";
import type { DataCatalogDocument } from "./data-catalog";
import {
  lintAspectUsage,
  lintEffectErrorExhaustiveness,
  lintSqlAgainstCatalog,
} from "./deep-diagnostics";
import type { ApplicationGraph } from "./types";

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
};

test("lintSqlAgainstCatalog detects unknown tables, unknown columns, and placeholder mismatches", () => {
  const source = `
    await db.query("SELECT id, missing_col FROM public.orders WHERE id = $1 AND total > $2", [orderId]);
    await db.query("SELECT id FROM public.ghost_table");
    await db.query("SELECT id, total FROM public.orders WHERE id = $1", [orderId]);
  `;
  const diags = lintSqlAgainstCatalog({ sourceText: source, file: "orders.ts", catalog: sampleCatalog });
  const codes = diags.map((d) => d.errorCode);
  expect(codes).toContain("SC4104"); // 2 placeholders, 1 arg
  expect(codes).toContain("SC4103"); // missing_col
  expect(codes).toContain("SC4102"); // ghost_table
  expect(diags.filter((d) => d.line === 4)).toHaveLength(0);
});

test("lintAspectUsage and lintEffectErrorExhaustiveness enforce compile-time aspect and Effect rules", () => {
  const graph: ApplicationGraph = {
    modules: [
      {
        name: "OrdersModule",
        className: "OrdersModule",
        file: "orders.module.ts",
        line: 1,
        imports: [],
        exports: [],
        providers: [],
        controllers: [
          {
            className: "OrdersController",
            path: "/orders",
            scope: "request",
            deps: [],
            file: "orders.controller.ts",
            importPath: "./orders.controller",
            routes: [
              {
                method: "POST",
                path: "/orders",
                handler: "create",
                command: "orders.create",
                aspects: [{ name: "rateLimitAspect", expression: "rateLimitAspect" }, { name: "otelAspect", expression: "otelAspect" }],
                effect: {
                  required: true,
                  errors: [{ tag: "UpstreamTimeout", status: 504, code: "UPSTREAM_UNKNOWN", outcomeUnknown: true, retryable: true }],
                },
              },
            ],
          },
        ],
        commands: [
          {
            className: "CreateOrder",
            name: "orders.create",
            transaction: "required",
            idempotency: "required",
            aspects: [{ name: "readCacheAspect", expression: "readCacheAspect" }],
          },
        ],
        jobs: [],
        queries: [],
      },
    ],
    externalTokens: [],
    diagnostics: [],
  };

  const aspDiags = lintAspectUsage(graph);
  expect(aspDiags.map((d) => d.errorCode)).toEqual(["SC4105", "SC4106"]);

  const effDiags = lintEffectErrorExhaustiveness(graph);
  expect(effDiags.map((d) => d.errorCode)).toEqual(["SC4107"]);
});
