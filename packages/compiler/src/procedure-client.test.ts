import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as ts from "./typescript";
import { renderClient } from "./generate";
import type { ApplicationGraph } from "./types";
import { writeFixtureProject } from "./fixtures/helpers";

const graph: ApplicationGraph = {
  externalTokens: [],
  modules: [{
    name: "items", className: "ItemsModule", file: "items.ts", line: 1,
    imports: [], providers: [], queries: [], exports: [],
    commands: [{ className: "Save", name: "item.save", permission: "save", transaction: "required", idempotency: "required" }],
    controllers: [{
      className: "ItemsController", path: "/tenants/:tenant/items", scope: "request",
      deps: [], file: "items.ts", importPath: "./items",
      schemaImports: { Result: "./schemas" },
      routes: [
        { method: "GET", path: "/:id", handler: "get", responses: { "200": "Result" } },
        { method: "POST", path: "/:id", handler: "save", command: "Save", responses: { "200": "Result" } },
      ],
    }],
  }],
};

test("grouped procedures preserve main runtime hooks, metadata and required execution types", async () => {
  const root = await mkdtemp(join(tmpdir(), "supacloud-procedure-group-"));
  try {
    await writeFixtureProject(root, {
      "client.ts": renderClient(graph, { rootDir: root, outDir: root }),
      "schemas.ts": 'export const Result = { type: "object", properties: { id: { type: "string" } }, required: ["id"] } as const;',
      "consumer.ts": [
        'import { createApiClient, createProcedureClient } from "./client";',
        "const client = createApiClient();",
        "const group = createProcedureClient(client);",
        'const input = { params: { tenant: "t", id: "1" } };',
        "const value: Promise<{ id: string }> = group.items.get.query(input);",
        "// @ts-expect-error Missing inherited path parameter.",
        'group.items.get.query({ params: { id: "1" } });',
        "// @ts-expect-error Missing explicit execution key.",
        "group.items.save.mutate(input);",
        "// @ts-expect-error Response types cannot be fabricated.",
        "const wrong: Promise<number> = group.items.get.query(input);",
        "// @ts-expect-error Missing required input.",
        "group.items.get.query();",
        "// @ts-expect-error Queries do not expose mutations.",
        "group.items.get.mutate(input);",
        'group.items.save.mutate(input, { idempotencyKey: "attempt-1" });',
        "const metadata: readonly unknown[] = client.procedures;",
      ].join("\n"),
    });
    await using program = (await ts.createProgram([join(root, "consumer.ts")], {
      strict: true, noEmit: true, skipLibCheck: true, types: [],
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: { typebox: [join(import.meta.dir, "../node_modules/typebox")] },
    }));
    expect((await ts.getPreEmitDiagnostics(program)).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
    const generated = await import(pathToFileURL(join(root, "client.ts")).href);
    const requests: { url: string; key: string | null }[] = [];
    let validations = 0;
    const client = generated.createApiClient({
      baseUrl: "https://example.test",
      procedureExecutionValidator: () => { validations++; },
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ url: String(input), key: new Headers(init?.headers).get("idempotency-key") });
        return Response.json({ id: "1" });
      },
    });
    expect(client.procedures).toBe(generated.API_PROCEDURES);
    expect(client.procedureClient.items.get.query).toBe(client.items.get.query);
    expect(generated.createProcedureClient(client)).toBe(client.procedureClient);
    const input = { params: { tenant: "t", id: "1" }, query: { fields: "id" } };
    await client.procedureClient.items.get.query(input);
    await expect(client.procedureClient.items.save.mutate(input)).rejects.toThrow("idempotencyKey");
    await client.procedureClient.items.save.mutate(input, { idempotencyKey: "attempt-1" });
    expect(requests).toEqual([
      { url: "https://example.test/tenants/t/items/1?fields=id", key: null },
      { url: "https://example.test/tenants/t/items/1?fields=id", key: "attempt-1" },
    ]);
    expect(validations).toBe(3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("required idempotency procedures omit idempotency-key from required input.headers while keeping other required headers", async () => {
  const headerGraph: ApplicationGraph = {
    externalTokens: [],
    modules: [{
      name: "orders", className: "OrdersModule", file: "orders.ts", line: 1,
      imports: [], providers: [], queries: [], exports: [],
      commands: [
        { className: "CreateOrder", name: "orders.create", permission: "orders.create", transaction: "required", idempotency: "required" },
        { className: "ApproveOrder", name: "orders.approve", permission: "orders.approve", transaction: "required", idempotency: "required" },
      ],
      controllers: [{
        className: "OrdersController", path: "/orders", scope: "request",
        deps: [], file: "orders.ts", importPath: "./orders",
        schemaImports: {
          Body: "./schemas",
          IdemHeaders: "./schemas",
          TenantHeaders: "./schemas",
          Result: "./schemas",
        },
        routes: [
          {
            method: "POST",
            path: "/",
            handler: "create",
            command: "CreateOrder",
            body: "Body",
            headers: "IdemHeaders",
            responses: { "200": "Result" },
          },
          {
            method: "POST",
            path: "/approve",
            handler: "approve",
            command: "ApproveOrder",
            body: "Body",
            headers: "TenantHeaders",
            responses: { "200": "Result" },
          },
        ],
      }],
    }],
  };

  const root = await mkdtemp(join(tmpdir(), "supacloud-procedure-headers-"));
  try {
    await writeFixtureProject(root, {
      "client.ts": renderClient(headerGraph, { rootDir: root, outDir: root }),
      "schemas.ts": [
        'export const Body = { type: "object", properties: { title: { type: "string" } }, required: ["title"] } as const;',
        'export const IdemHeaders = { type: "object", properties: { "idempotency-key": { type: "string" } }, required: ["idempotency-key"] } as const;',
        'export const TenantHeaders = { type: "object", properties: { "idempotency-key": { type: "string" }, "x-tenant": { type: "string" } }, required: ["idempotency-key", "x-tenant"] } as const;',
        'export const Result = { type: "object", properties: { id: { type: "string" } }, required: ["id"] } as const;',
      ].join("\n"),
      "consumer.ts": [
        'import { createApiClient, type ProcedureInput } from "./client";',
        "const client = createApiClient();",
        '// Procedure call omits redundant headers: { "idempotency-key": ... }',
        'const okCreate: Promise<{ id: string }> = client.orders.create.mutate({ body: { title: "A" } }, { idempotencyKey: "k-1" });',
        "// @ts-expect-error Raw route call still requires headers.",
        'client.orders.create({ body: { title: "A" } });',
        '// Other required headers stay mandatory even when idempotency-key is omitted.',
        'const okApprove: Promise<{ id: string }> = client.orders.approve.mutate({ body: { title: "B" }, headers: { "x-tenant": "t1" } }, { idempotencyKey: "k-2" });',
        "// @ts-expect-error Missing x-tenant header.",
        'client.orders.approve.mutate({ body: { title: "B" } }, { idempotencyKey: "k-3" });',
        "type CreateInferred = ProcedureInput<{ body: { title: string }; headers: { \"idempotency-key\": string } }, \"required\">;",
        'const checkInferred: CreateInferred = { body: { title: "C" } };',
        "void okCreate; void okApprove; void checkInferred;",
      ].join("\n"),
    });
    await using program = (await ts.createProgram([join(root, "consumer.ts")], {
      strict: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: { typebox: [join(import.meta.dir, "../node_modules/typebox")] },
    }));
    expect((await ts.getPreEmitDiagnostics(program)).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);

    const generated = await import(pathToFileURL(join(root, "client.ts")).href);
    const seenHeaders: Array<string | null> = [];
    const client = generated.createApiClient({
      baseUrl: "https://example.test",
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenHeaders.push(new Headers(init?.headers).get("idempotency-key"));
        return Response.json({ id: "ord-1" });
      },
    });
    const res = await client.orders.create.mutate({ body: { title: "Order 1" } }, { idempotencyKey: "idem-99" });
    expect(res).toEqual({ id: "ord-1" });
    expect(seenHeaders).toEqual(["idem-99"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
