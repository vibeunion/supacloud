import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildCompilerModelContextManifest,
  classifyAgentOperationSemantics,
  renderCompilerLlmsTxt,
} from "./agent-surface";
import {
  CLUSTER_LOGIN_ROLES,
  DATA_CATALOG_GAPS,
  DATA_CATALOG_VERSION,
  DATA_PLANE_ROLES,
  PUBLIC_GRAPHQL_CONTRACT,
  type DataCatalogDocument,
} from "./data-catalog";
import { renderApplication, renderOpenApi, writeRenderedApplication } from "./generate";
import type { ApplicationGraph } from "./types";

function createSampleGraph(options?: { includeBodyRef?: boolean }): ApplicationGraph {
  const includeBodyRef = options?.includeBodyRef ?? true;
  return {
    externalTokens: [],
    modules: [
      {
        name: "OrdersModule",
        className: "OrdersModule",
        file: "/app/src/orders.module.ts",
        line: 1,
        imports: [],
        providers: [],
        queries: [],
        exports: [],
        controllers: [
          {
            className: "OrdersController",
            path: "/orders",
            scope: "application",
            deps: [],
            file: "/app/src/orders.controller.ts",
            importPath: "./orders.controller",
            routes: [
              {
                method: "GET",
                path: "/",
                handler: "listOrders",
                title: "List purchase orders",
                queryBindings: ["status", "page", "q"],
              },
              {
                method: "POST",
                path: "/",
                handler: "createOrder",
                title: "Create purchase order",
                command: "CreateOrderCommand",
                ...(includeBodyRef ? { body: "CreateOrderBody" } : {}),
                idempotency: "required",
              },
              {
                method: "POST",
                path: "/:orderId/approve",
                handler: "approveOrder",
                title: "Approve purchase order",
                command: "ApproveOrderCommand",
                pathParams: ["orderId"],
                permission: "orders:approve",
                idempotency: "required",
              },
              {
                method: "DELETE",
                path: "/:orderId",
                handler: "deleteOrder",
                title: "Delete purchase order",
                pathParams: ["orderId"],
                permission: "orders:delete",
              },
              {
                method: "GET",
                path: "/internal-metrics",
                handler: "internalMetrics",
                data: { openapi: { hide: true } },
              },
            ],
          },
        ],
        commands: [
          {
            name: "orders.create",
            className: "CreateOrderCommand",
            file: "/app/src/create-order.command.ts",
            permission: "orders:write",
            transaction: "required",
            idempotency: "required",
          },
          {
            name: "orders.approve",
            className: "ApproveOrderCommand",
            file: "/app/src/approve-order.command.ts",
            permission: "orders:approve",
            transaction: "required",
            idempotency: "required",
          },
        ],
        jobs: [],
      },
    ],
  };
}

function createSampleCatalog(): DataCatalogDocument {
  const zeroHash = "0".repeat(64);
  return {
    version: DATA_CATALOG_VERSION,
    schemaOwner: "zenstack",
    database: "postgresql",
    schemaPath: "schema.zmodel",
    schemaHash: zeroHash,
    authType: null,
    authClaims: [],
    enums: [
      {
        name: "OrderStatus",
        values: [
          { name: "draft", value: "draft" },
          { name: "approved", value: "approved" },
        ],
      },
    ],
    models: [
      {
        name: "PurchaseOrder",
        table: "purchase_orders",
        schema: "public",
        ignored: false,
        identity: "field",
        fields: [
          {
            name: "id",
            column: "id",
            kind: "scalar",
            typeName: "String",
            optional: false,
            array: false,
            id: true,
            unique: true,
            ignored: false,
          },
          {
            name: "status",
            column: "status",
            kind: "enum",
            typeName: "OrderStatus",
            optional: false,
            array: false,
            id: false,
            unique: false,
            ignored: false,
          },
          {
            name: "metadata",
            column: "metadata",
            kind: "scalar",
            typeName: "Json",
            optional: true,
            array: false,
            id: false,
            unique: false,
            ignored: false,
          },
        ],
      },
    ],
    authorization: {
      identity: "gotrue-jwt",
      roles: [...DATA_PLANE_ROLES],
      clusterLoginRolesUnchanged: [...CLUSTER_LOGIN_ROLES],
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
      publicPath: PUBLIC_GRAPHQL_CONTRACT.path,
      rewritePath: PUBLIC_GRAPHQL_CONTRACT.rewritePath,
      acceptProfile: null,
      contentProfile: null,
      dialect: PUBLIC_GRAPHQL_CONTRACT.dialect,
      generatedFromCatalog: true,
      clientDefault: PUBLIC_GRAPHQL_CONTRACT.path,
      postrustHasuraDialect: "public-contract",
    },
    policyRls: {
      status: "no-row-policy",
      reading: "no-row-policy-declared",
      role: "authenticated",
      statementCount: 0,
      hash: zeroHash,
      reason: null,
    },
    gaps: [...DATA_CATALOG_GAPS],
  };
}

describe("agent-surface compiler contracts", () => {
  test("classifies read, write, and destructive operations deterministically", () => {
    expect(
      classifyAgentOperationSemantics({
        method: "GET",
        path: "/orders",
        handler: "listOrders",
      }),
    ).toEqual({
      sideEffect: "read",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      requiresConfirmation: false,
      permission: null,
    });

    expect(
      classifyAgentOperationSemantics({
        method: "POST",
        path: "/orders",
        handler: "createOrder",
        commandName: "orders.create",
        permission: "orders:write",
        idempotency: "required",
      }),
    ).toEqual({
      sideEffect: "write",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      requiresConfirmation: true,
      permission: "orders:write",
    });

    expect(
      classifyAgentOperationSemantics({
        method: "POST",
        path: "/orders/:orderId/approve",
        handler: "approveOrder",
        commandName: "orders.approve",
        permission: "orders:approve",
        idempotency: "required",
      }),
    ).toEqual({
      sideEffect: "destructive",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      requiresConfirmation: true,
      permission: "orders:approve",
    });
  });

  test("builds model-context manifest with permission pruning and catalog filter fields", () => {
    const graph = createSampleGraph();
    const catalog = createSampleCatalog();
    const manifest = buildCompilerModelContextManifest(graph, {
      name: "Order Service",
      version: "2.1.0",
      openapiPath: "/openapi.json",
      catalog,
      allowedPermissions: ["orders:write"],
    });

    expect(manifest.schemaVersion).toBe("2026-11");
    expect(manifest.openapiPath).toBe("/openapi.json");
    expect(manifest.resources).toEqual([
      {
        name: "PurchaseOrder",
        table: "purchase_orders",
        schema: "public",
        filterableFields: ["id", "status"],
        operations: ["read", "create", "update", "delete"],
      },
    ]);

    // Hidden routes and unauthorized destructive routes must be excluded.
    expect(manifest.tools.map((t) => `${t.method} ${t.path}`)).toEqual([
      "GET /orders",
      "POST /orders",
    ]);

    const createTool = manifest.tools.find((t) => t.method === "POST");
    expect(createTool?.inputSchema.required).toEqual(["body", "idempotencyKey"]);
    expect(createTool?.annotations.requiresConfirmation).toBe(true);
  });

  test("renders /llms.txt with URL filter parameter conventions and safety badges", () => {
    const llmsTxt = renderCompilerLlmsTxt(createSampleGraph(), {
      name: "Order Service",
      openapiPath: "/openapi.json",
      catalog: createSampleCatalog(),
    });

    expect(llmsTxt).toContain("# Order Service");
    expect(llmsTxt).toContain("`/.well-known/model-context.json`");
    expect(llmsTxt).toContain("?page=1&pageSize=20&sort=<field>&order=asc|desc&q=<keyword>&<field>=<exactValue>");
    expect(llmsTxt).toContain("`purchase_orders` (model `PurchaseOrder`, schema `public`): filterable fields = id, status");
    expect(llmsTxt).toContain("`GET /orders` (ordersmodule_orders_listorders) [read-only]");
    expect(llmsTxt).toContain("`POST /orders/:orderId/approve` (ordersmodule_orders_approveorder) [destructive: confirm-required]");
    expect(llmsTxt).not.toContain("/internal-metrics");
  });

  test("emits x-supacloud.agent semantics inside rendered OpenAPI 3.1 document", async () => {
    const source = renderOpenApi(createSampleGraph({ includeBodyRef: false }), {
      rootDir: "/app",
      outDir: "/app/.supacloud/generated",
      openApi: { title: "Order Service", version: "1.0.0" },
    });
    const tempDir = mkdtempSync(join(tmpdir(), "supacloud-agent-openapi-"));
    try {
      const modulePath = join(tempDir, "openapi.ts");
      writeFileSync(modulePath, source, "utf8");
      const loaded = (await import(pathToFileURL(modulePath).href)) as {
        createOpenApiDocument: () => {
          paths: Record<string, Record<string, Record<string, unknown>>>;
        };
      };
      const doc = loaded.createOpenApiDocument();
      const listOp = doc.paths["/orders"]?.["get"]?.["x-supacloud"] as Record<string, unknown>;
      const approveOp = doc.paths["/orders/{orderId}/approve"]?.["post"]?.["x-supacloud"] as Record<string, unknown>;

      expect(listOp["agent"]).toEqual({
        sideEffect: "read",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        requiresConfirmation: false,
        permission: null,
      });
      expect(approveOp["agent"]).toEqual({
        sideEffect: "destructive",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        requiresConfirmation: true,
        permission: "orders:approve",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("includes wildcard path parameters and supports overriding browser runtime tools", () => {
    const base = createSampleGraph();
    const graph: ApplicationGraph = {
      ...base,
      modules: base.modules.map((module, moduleIndex) => moduleIndex !== 0 ? module : {
        ...module,
        controllers: module.controllers.map((controller) => ({
          ...controller,
          routes: [...controller.routes, { method: "GET", path: "/files/*", handler: "listFiles" }],
        })),
      }),
    };
    const manifest = buildCompilerModelContextManifest(graph);
    const wildcardTool = manifest.tools.find((tool) => tool.path === "/orders/files/*");
    expect(wildcardTool?.inputSchema.properties["*"]).toBeDefined();
    expect(wildcardTool?.inputSchema.required).toContain("*");

    const llmsTxt = renderCompilerLlmsTxt(graph, { browserRuntimeTools: [] });
    expect(llmsTxt).not.toContain("Host-provided browser runtime tools:");
    expect(llmsTxt).toContain("`GET /orders/files/*`");
  });

  test("writes llms.txt and .well-known/model-context.json with application artifacts", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "supacloud-agent-surface-"));
    try {
      const options = {
        rootDir: tempRoot,
        outDir: join(tempRoot, "generated"),
        generateOpenApi: true,
        openApi: { title: "Order Service", version: "2.1.0", description: "Orders agent surface" },
      };
      const rendered = renderApplication(createSampleGraph(), options);
      expect(rendered.llmsTxt).toContain("# Order Service");
      expect(rendered.modelContextManifestJson).toContain("\"openapiPath\": \"/openapi.json\"");

      const written = await writeRenderedApplication(rendered, options);
      expect(written).toContain(join(options.outDir, "llms.txt"));
      expect(written).toContain(join(options.outDir, ".well-known", "model-context.json"));
      expect(readFileSync(join(options.outDir, "llms.txt"), "utf8")).toContain("# Order Service");
      const manifest = JSON.parse(readFileSync(join(options.outDir, ".well-known", "model-context.json"), "utf8")) as {
        name: string;
        version: string;
        openapiPath?: string;
      };
      expect(manifest.name).toBe("Order Service");
      expect(manifest.version).toBe("2.1.0");
      expect(manifest.openapiPath).toBe("/openapi.json");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
